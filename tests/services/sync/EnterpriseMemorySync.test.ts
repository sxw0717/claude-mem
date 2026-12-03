import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  deriveEnterpriseMemoryId,
  isSelfOriginatedEnterpriseMemory,
  disableEnterpriseMemorySync,
  enterpriseMemorySyncConfigFromEnv,
  installEnterpriseMemorySyncSchema,
} from '../../../src/services/sync/EnterpriseMemorySync.js';

let db: Database | null = null;
afterEach(() => {
  db?.close();
  db = null;
});

function createDatabase(): Database {
  db = new Database(':memory:');
  db.exec([
    'CREATE TABLE observations (',
    '  id INTEGER PRIMARY KEY AUTOINCREMENT,',
    '  project TEXT NOT NULL,',
    '  text TEXT,',
    '  type TEXT NOT NULL,',
    '  title TEXT,',
    '  subtitle TEXT,',
    '  facts TEXT,',
    '  narrative TEXT,',
    '  concepts TEXT,',
    '  files_read TEXT,',
    '  files_modified TEXT,',
    '  metadata TEXT,',
    '  origin_device_id TEXT,',
    '  origin_local_id TEXT,',
    "  sync_rev TEXT NOT NULL DEFAULT '1',",
    '  created_at_epoch INTEGER NOT NULL',
    ')',
  ].join('\n'));
  return db;
}

describe('EnterpriseMemorySync local outbox', () => {
  it('backfills saved native observations and scopes the outbox to one local project', () => {
    const database = createDatabase();
    database.prepare('INSERT INTO observations (project, type, created_at_epoch) VALUES (?, ?, ?)').run('/repo-a', 'discovery', 100);
    database.prepare('INSERT INTO observations (project, type, created_at_epoch) VALUES (?, ?, ?)').run('/repo-b', 'discovery', 100);

    installEnterpriseMemorySyncSchema(database, '/repo-a');

    const rows = database.prepare('SELECT local_id, operation, revision FROM enterprise_memory_outbox ORDER BY local_id').all() as Array<{ local_id: number; operation: string; revision: number }>;
    expect(rows).toEqual([{ local_id: 1, operation: 'upsert', revision: 1 }]);
  });

  it('increments revisions for native updates and turns deletes into tombstones', () => {
    const database = createDatabase();
    installEnterpriseMemorySyncSchema(database, '/repo-a');
    const inserted = database.prepare('INSERT INTO observations (project, type, title, created_at_epoch) VALUES (?, ?, ?, ?)')
      .run('/repo-a', 'discovery', 'Initial title', 100) as { lastInsertRowid: number };

    database.prepare('UPDATE observations SET title = ? WHERE id = ?').run('Updated title', inserted.lastInsertRowid);
    let row = database.prepare('SELECT operation, revision FROM enterprise_memory_outbox WHERE local_id = ?').get(inserted.lastInsertRowid) as { operation: string; revision: number };
    expect(row).toEqual({ operation: 'upsert', revision: 2 });

    database.prepare('DELETE FROM observations WHERE id = ?').run(inserted.lastInsertRowid);
    row = database.prepare('SELECT operation, revision FROM enterprise_memory_outbox WHERE local_id = ?').get(inserted.lastInsertRowid) as { operation: string; revision: number };
    expect(row).toEqual({ operation: 'delete', revision: 3 });
  });

  it('does not enqueue remote apply, but queues a local deletion of an imported shared memory', () => {
    const database = createDatabase();
    installEnterpriseMemorySyncSchema(database, '/repo-a');
    const imported = database.prepare(
      'INSERT INTO observations (project, type, title, origin_device_id, origin_local_id, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('/repo-a', 'discovery', 'Shared title', 'enterprise:team-1', 'remote-123', 100) as { lastInsertRowid: number };

    expect(database.prepare('SELECT COUNT(*) AS count FROM enterprise_memory_outbox').get()).toEqual({ count: 0 });
    database.prepare('DELETE FROM observations WHERE id = ?').run(imported.lastInsertRowid);
    const row = database.prepare('SELECT operation, remote_id FROM enterprise_memory_outbox WHERE local_id = ?').get(imported.lastInsertRowid) as { operation: string; remote_id: string };
    expect(row).toEqual({ operation: 'delete', remote_id: 'remote-123' });
  });

  it('suppresses tombstones while applying a remote cursor page', () => {
    const database = createDatabase();
    installEnterpriseMemorySyncSchema(database, '/repo-a');
    database.prepare('UPDATE enterprise_memory_sync_state SET applying_remote = 1 WHERE singleton = 1').run();
    const inserted = database.prepare('INSERT INTO observations (project, type, created_at_epoch) VALUES (?, ?, ?)')
      .run('/repo-a', 'discovery', 100) as { lastInsertRowid: number };
    database.prepare('DELETE FROM observations WHERE id = ?').run(inserted.lastInsertRowid);
    database.prepare('UPDATE enterprise_memory_sync_state SET applying_remote = 0 WHERE singleton = 1').run();
    expect(database.prepare('SELECT COUNT(*) AS count FROM enterprise_memory_outbox').get()).toEqual({ count: 0 });
  });

  it('stops queueing local writes when the enterprise integration is disabled', () => {
    const database = createDatabase();
    installEnterpriseMemorySyncSchema(database, '/repo-a');
    disableEnterpriseMemorySync(database);
    database.prepare('INSERT INTO observations (project, type, created_at_epoch) VALUES (?, ?, ?)').run('/repo-a', 'discovery', 100);
    expect(database.prepare('SELECT COUNT(*) AS count FROM enterprise_memory_outbox').get()).toEqual({ count: 0 });
  });

  it('refuses to reuse a cursor for a different enterprise server or project', () => {
    const database = createDatabase();
    installEnterpriseMemorySyncSchema(database, '/repo-a', 'project-1', 'https://one.example.com');
    expect(() => installEnterpriseMemorySyncSchema(database, '/repo-a', 'project-2', 'https://one.example.com')).toThrow();
    expect(() => installEnterpriseMemorySyncSchema(database, '/repo-a', 'project-1', 'https://two.example.com')).toThrow();
  });

  it('trusts self-origin metadata only when the remote ID matches the deterministic local ID', () => {
    const deviceId = 'device-a';
    const remoteId = deriveEnterpriseMemoryId(deviceId, 42);

    expect(isSelfOriginatedEnterpriseMemory(deviceId, remoteId, deviceId, '42')).toBe(true);
    expect(isSelfOriginatedEnterpriseMemory(deviceId, 'em_forged', deviceId, '42')).toBe(false);
    expect(isSelfOriginatedEnterpriseMemory(deviceId, remoteId, 'device-b', '42')).toBe(false);
    expect(isSelfOriginatedEnterpriseMemory(deviceId, remoteId, deviceId, '042')).toBe(false);
    expect(isSelfOriginatedEnterpriseMemory(deviceId, remoteId, deviceId, 'not-an-id')).toBe(false);
  });

  it('derives stable opaque IDs and requires complete HTTPS configuration', () => {
    expect(deriveEnterpriseMemoryId('device-a', 42)).toBe(deriveEnterpriseMemoryId('device-a', 42));
    expect(deriveEnterpriseMemoryId('device-a', 42)).not.toBe(deriveEnterpriseMemoryId('device-b', 42));
    expect(deriveEnterpriseMemoryId('device-a', 42)).toMatch(/^em_[a-f0-9]{64}$/);

    const config = enterpriseMemorySyncConfigFromEnv({
      CLAUDE_MEM_ENTERPRISE_SYNC_URL: 'https://memory.example.com',
      CLAUDE_MEM_ENTERPRISE_SYNC_API_KEY: 'secret',
      CLAUDE_MEM_ENTERPRISE_SYNC_PROJECT_ID: 'project-1',
      CLAUDE_MEM_ENTERPRISE_SYNC_LOCAL_PROJECT: '/repo-a',
    });
    expect(config?.projectId).toBe('project-1');
    expect(enterpriseMemorySyncConfigFromEnv({
      CLAUDE_MEM_ENTERPRISE_SYNC_URL: 'http://remote.example.com',
      CLAUDE_MEM_ENTERPRISE_SYNC_API_KEY: 'secret',
      CLAUDE_MEM_ENTERPRISE_SYNC_PROJECT_ID: 'project-1',
      CLAUDE_MEM_ENTERPRISE_SYNC_LOCAL_PROJECT: '/repo-a',
    })).toBeNull();
  });
});
