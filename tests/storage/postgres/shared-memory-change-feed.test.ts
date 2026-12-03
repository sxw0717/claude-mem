// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import pg from 'pg';
import { bootstrapServerPostgresSchema } from '../../../src/storage/postgres/schema.js';
import { PostgresObservationRepository } from '../../../src/storage/postgres/observations.js';
import { SharedMemoryNotificationHub } from '../../../src/server/realtime/SharedMemoryNotificationHub.js';
import { createIsolatedSchema, dropSchema, poolForSchema } from '../../sdk/pg-isolation.js';

const databaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe('saved-memory change feed', () => {
  if (!databaseUrl) {
    it.skip('requires CLAUDE_MEM_TEST_POSTGRES_URL', () => {});
    return;
  }

  let pool: pg.Pool;
  let schema: string;

  beforeEach(async () => {
    schema = await createIsolatedSchema(databaseUrl, 'cm_memory_changes');
    pool = poolForSchema(databaseUrl, schema);
    await bootstrapServerPostgresSchema(pool, 'off');
    await pool.query("INSERT INTO teams (id, name) VALUES ('team-1', 'Team')");
    await pool.query("INSERT INTO projects (id, team_id, name) VALUES ('project-1', 'team-1', 'Project')");
  });

  afterEach(async () => {
    await pool.end();
    await dropSchema(databaseUrl, schema);
  });

  it('records saved insert/update/delete changes but ignores embedding-only updates', async () => {
    await pool.query(
      `INSERT INTO observations (id, team_id, project_id, kind, content, metadata)
       VALUES ('memory-1', 'team-1', 'project-1', 'fact', 'first saved value', '{"source":"manual"}'::jsonb)`,
    );

    await pool.query(
      "UPDATE observations SET embedding = '{}'::jsonb WHERE id = 'memory-1'",
    );
    let changes = await pool.query(
      'SELECT change_id::text AS cursor, operation, record FROM shared_memory_changes ORDER BY change_id',
    );
    expect(changes.rows).toHaveLength(1);
    expect(changes.rows[0]?.operation).toBe('upsert');
    expect(changes.rows[0]?.record.content).toBe('first saved value');

    await pool.query("UPDATE observations SET content = 'edited saved value' WHERE id = 'memory-1'");
    await pool.query("DELETE FROM observations WHERE id = 'memory-1'");

    changes = await pool.query(
      'SELECT change_id::text AS cursor, operation, record FROM shared_memory_changes ORDER BY change_id',
    );
    expect(changes.rows).toHaveLength(3);
    expect(changes.rows.map(row => row.operation)).toEqual(['upsert', 'upsert', 'delete']);
    expect(changes.rows[1]?.record.content).toBe('edited saved value');
    expect(changes.rows[2]?.record.id).toBe('memory-1');
    expect(changes.rows[0]?.cursor).toBe('1');
    expect(changes.rows[1]?.cursor).toBe('2');
    expect(changes.rows[2]?.cursor).toBe('3');
  });

  it('makes saved-memory imports idempotent and never silently overwrites conflicts', async () => {
    const repo = new PostgresObservationRepository(pool);
    const input = {
      id: 'stable-local-memory',
      projectId: 'project-1',
      teamId: 'team-1',
      kind: 'fact',
      content: 'original saved memory',
      metadata: { source: 'local-sqlite' },
    };

    const first = await repo.createSynced(input);
    expect(first.outcome).toBe('created');

    const replay = await repo.createSynced(input);
    expect(replay.outcome).toBe('unchanged');

    const conflict = await repo.createSynced({
      ...input,
      content: 'different content from a stale local copy',
    });
    expect(conflict.outcome).toBe('conflict');

    const saved = await pool.query(
      "SELECT content FROM observations WHERE id = 'stable-local-memory'",
    );
    expect(saved.rows[0]?.content).toBe('original saved memory');

    const changes = await pool.query(
      "SELECT operation FROM shared_memory_changes WHERE observation_id = 'stable-local-memory'",
    );
    expect(changes.rows.map(row => row.operation)).toEqual(['upsert']);
  });

  it('delivers only a scope-and-cursor wake-up after the memory transaction commits', async () => {
    const listener = await pool.connect();
    const writer = await pool.connect();
    let delivered = false;
    let resolveNotification: ((value: { teamId: string; projectId: string; cursor: string }) => void) | null = null;
    const notification = new Promise<{ teamId: string; projectId: string; cursor: string }>(resolve => {
      resolveNotification = resolve;
    });
    const onNotification = (message: { channel?: string; payload?: string }) => {
      if (message.channel === 'shared_memory_changes' && message.payload) {
        delivered = true;
        resolveNotification?.(JSON.parse(message.payload));
      }
    };
    const notifyTeamId = schema;
    const notifyProjectId = schema + '_project';
    let notificationTimeout: ReturnType<typeof setTimeout> | null = null;
    try {
      await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [notifyTeamId, 'Notification Team']);
      await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3)', [notifyProjectId, notifyTeamId, 'Notification Project']);
      listener.on('notification', onNotification);
      await listener.query('LISTEN shared_memory_changes');
      await writer.query('BEGIN');
      await writer.query(
        'INSERT INTO observations (id, team_id, project_id, kind, content) VALUES ($1, $2, $3, $4, $5)',
        ['notify-memory', notifyTeamId, notifyProjectId, 'fact', 'committed later'],
      );
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(delivered).toBe(false);

      await writer.query('COMMIT');
      const timeoutPromise = new Promise<never>((_, reject) => {
        notificationTimeout = setTimeout(() => reject(new Error('notification timeout')), 1_000);
      });
      const payload = await Promise.race([notification, timeoutPromise]);
      expect(payload).toEqual({ teamId: notifyTeamId, projectId: notifyProjectId, cursor: '1' });
    } finally {
      if (notificationTimeout) clearTimeout(notificationTimeout);
      listener.removeListener('notification', onNotification);
      await writer.query('ROLLBACK').catch(() => {});
      await listener.query('UNLISTEN shared_memory_changes').catch(() => {});
      listener.release();
      writer.release();
    }
  });


  it('multiplexes committed change notifications through the shared listener hub', async () => {
    const hub = new SharedMemoryNotificationHub(pool);
    let notificationTimeout: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe = () => {};
    try {
      let resolveNotice!: (value: { teamId: string; projectId: string; cursor: string }) => void;
      const notice = new Promise<{ teamId: string; projectId: string; cursor: string }>(resolve => {
        resolveNotice = resolve;
      });
      // subscribe() resolves only after LISTEN registration has completed.
      unsubscribe = await hub.subscribe(resolveNotice);
      await pool.query(
        `INSERT INTO observations (id, team_id, project_id, kind, content)
         VALUES ('hub-memory', 'team-1', 'project-1', 'fact', 'wake the subscribers')`,
      );
      const timeout = new Promise<never>((_, reject) => {
        notificationTimeout = setTimeout(() => reject(new Error('shared listener notification timeout')), 1_000);
      });
      await expect(Promise.race([notice, timeout])).resolves.toEqual({
        teamId: 'team-1', projectId: 'project-1', cursor: '1',
      });
    } finally {
      if (notificationTimeout) clearTimeout(notificationTimeout);
      unsubscribe();
      hub.close();
    }
  });

  it('rolls back the change-feed row with the observation transaction', async () => {
    await pool.query('BEGIN');
    await pool.query(
      `INSERT INTO observations (id, team_id, project_id, kind, content)
       VALUES ('rolled-back-memory', 'team-1', 'project-1', 'fact', 'must not escape rollback')`,
    );
    await pool.query('ROLLBACK');

    const result = await pool.query('SELECT change_id FROM shared_memory_changes');
    expect(result.rows).toHaveLength(0);
    const observations = await pool.query(
      "SELECT id FROM observations WHERE id = 'rolled-back-memory'",
    );
    expect(observations.rows).toHaveLength(0);
  });

  it('serializes same-team feed writers so cursors follow commit order', async () => {
    const first = await pool.connect();
    const second = await pool.connect();
    let secondSettled = false;
    try {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await first.query(
        `INSERT INTO observations (id, team_id, project_id, kind, content)
         VALUES ('first-transaction', 'team-1', 'project-1', 'fact', 'first')`,
      );
      const pendingSecond = second.query(
        `INSERT INTO observations (id, team_id, project_id, kind, content)
         VALUES ('second-transaction', 'team-1', 'project-1', 'fact', 'second')`,
      ).then(() => { secondSettled = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(secondSettled).toBe(false);

      await first.query('COMMIT');
      await pendingSecond;
      await second.query('COMMIT');

      const changes = await pool.query(
        'SELECT observation_id, change_id::text AS cursor FROM shared_memory_changes ORDER BY change_id',
      );
      expect(changes.rows.map(row => row.observation_id)).toEqual([
        'first-transaction',
        'second-transaction',
      ]);
      expect(changes.rows.map(row => row.cursor)).toEqual(['1', '2']);
    } finally {
      await first.query('ROLLBACK').catch(() => {});
      await second.query('ROLLBACK').catch(() => {});
      first.release();
      second.release();
    }
  });

  it('emits a tombstone under the old scope when a saved memory changes project', async () => {
    await pool.query("INSERT INTO projects (id, team_id, name) VALUES ('project-2', 'team-1', 'Second')");
    await pool.query(
      `INSERT INTO observations (id, team_id, project_id, kind, content)
       VALUES ('moving-memory', 'team-1', 'project-1', 'fact', 'move me')`,
    );
    await pool.query(
      "UPDATE observations SET project_id = 'project-2' WHERE id = 'moving-memory'",
    );

    const result = await pool.query(
      'SELECT project_id, operation FROM shared_memory_changes WHERE observation_id = $1 ORDER BY change_id',
      ['moving-memory'],
    );
    expect(result.rows.map(row => [row.project_id, row.operation])).toEqual([
      ['project-1', 'upsert'],
      ['project-1', 'delete'],
      ['project-2', 'upsert'],
    ]);
  });

  it('preserves the originating device identity in delete and old-scope tombstones', async () => {
    const syncMetadata = {
      enterpriseSync: { originDeviceId: 'device-origin', originLocalId: '42' },
    };
    await pool.query(
      `INSERT INTO observations (id, team_id, project_id, kind, content, metadata)
       VALUES ('origin-delete', 'team-1', 'project-1', 'fact', 'delete me', $1::jsonb)`,
      [JSON.stringify(syncMetadata)],
    );
    await pool.query("DELETE FROM observations WHERE id = 'origin-delete'");

    const deleted = await pool.query(
      `SELECT operation, record->'metadata'->'enterpriseSync' AS origin
       FROM shared_memory_changes
       WHERE observation_id = 'origin-delete'
       ORDER BY change_id DESC LIMIT 1`,
    );
    expect(deleted.rows[0]).toEqual({
      operation: 'delete',
      origin: syncMetadata.enterpriseSync,
    });

    await pool.query("INSERT INTO projects (id, team_id, name) VALUES ('project-2', 'team-1', 'Second')");
    await pool.query(
      `INSERT INTO observations (id, team_id, project_id, kind, content, metadata)
       VALUES ('origin-move', 'team-1', 'project-1', 'fact', 'move me', $1::jsonb)`,
      [JSON.stringify(syncMetadata)],
    );
    await pool.query("UPDATE observations SET project_id = 'project-2' WHERE id = 'origin-move'");

    const moved = await pool.query(
      `SELECT project_id, operation, record->'metadata'->'enterpriseSync' AS origin
       FROM shared_memory_changes
       WHERE observation_id = 'origin-move' AND operation = 'delete'`,
    );
    expect(moved.rows).toEqual([{
      project_id: 'project-1',
      operation: 'delete',
      origin: syncMetadata.enterpriseSync,
    }]);
  });

});
