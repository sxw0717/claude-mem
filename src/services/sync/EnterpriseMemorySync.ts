import { createHash } from 'crypto';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import type { ParsedObservation } from '../../sdk/parser.js';
import { logger } from '../../utils/logger.js';
import { emitContextInvalidation } from '../../shared/context-invalidation.js';
import type { SessionStore } from '../sqlite/SessionStore.js';
import type { ChromaSync } from './ChromaSync.js';

export interface EnterpriseMemorySyncConfig {
  baseUrl: string;
  apiKey: string;
  projectId: string;
  localProject: string;
  intervalMs?: number;
}

interface OutboxRow {
  local_id: number;
  operation: 'upsert' | 'delete';
  revision: number;
  project: string;
  remote_id: string | null;
  source_sync_rev: string | null;
  blocked_reason: string | null;
  observation_id: number | null;
  memory_session_id: string | null;
  observation_project: string | null;
  text: string | null;
  type: string | null;
  title: string | null;
  subtitle: string | null;
  facts: string | null;
  narrative: string | null;
  concepts: string | null;
  files_read: string | null;
  files_modified: string | null;
  prompt_number: number | null;
  discovery_tokens: number | null;
  agent_type: string | null;
  agent_id: string | null;
  metadata: string | null;
  created_at: string | null;
  created_at_epoch: number | null;
  generated_by_model: string | null;
}

interface EnterpriseChange {
  cursor: string;
  observationId: string;
  teamId: string;
  projectId: string;
  operation: 'upsert' | 'delete';
  record: Record<string, unknown> | null;
  createdAt: string;
}

interface RemoteObservation {
  id: string;
  kind: string;
  content: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

interface ChromaApply {
  id: number;
  memorySessionId: string;
  project: string;
  observation: ParsedObservation & { text?: string | null };
  promptNumber: number;
  createdAtEpoch: number;
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function jsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

function redactLocalProjectPath(value: string | null, projectRoot: string): string | null {
  if (value == null) return null;
  const variants = [projectRoot, projectRoot.replace(/\\/g, '/'), projectRoot.replace(/\//g, '\\\\')];
  let redacted = value;
  for (const variant of variants) {
    if (variant.length > 1) redacted = redacted.split(variant).join('');
  }
  return redacted;
}

function projectRelativePaths(value: unknown, projectRoot: string): string[] {
  return jsonArray(value).map(filePath => {
    const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\');
    if (windowsAbsolute && !path.isAbsolute(filePath)) return null;
    if (!path.isAbsolute(filePath)) return filePath;
    const relative = path.relative(projectRoot, filePath);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    return relative;
  }).filter((filePath): filePath is string => typeof filePath === 'string' && filePath.length > 0);
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberValue(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function createdAtEpoch(value: unknown, fallback: unknown): number {
  const candidate = typeof value === 'string'
    ? Date.parse(value)
    : typeof fallback === 'string'
      ? Date.parse(fallback)
      : numberValue(fallback, Date.now());
  return Number.isFinite(candidate) && candidate > 0 ? candidate : Date.now();
}

function remoteContent(row: Pick<OutboxRow, 'title' | 'subtitle' | 'text' | 'narrative' | 'facts' | 'type'>, projectRoot: string): string {
  const facts = jsonArray(row.facts).map(fact => redactLocalProjectPath(fact, projectRoot) ?? '');
  const value = [
    redactLocalProjectPath(row.title, projectRoot),
    redactLocalProjectPath(row.subtitle, projectRoot),
    redactLocalProjectPath(row.narrative, projectRoot),
    redactLocalProjectPath(row.text, projectRoot),
    ...facts,
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join('\n');
  return (value || row.type || 'Saved memory').slice(0, 200_000);
}

export function deriveEnterpriseMemoryId(deviceId: string, localId: number): string {
  return 'em_' + createHash('sha256').update(deviceId + ':' + String(localId)).digest('hex');
}

/**
 * Sync origin metadata arrives from the shared server and is therefore
 * untrusted. A record is considered native to this device only when this
 * local SQLite database has an acknowledgement for that exact remote ID and
 * the ID matches the device's deterministic local-ID mapping. Merely claiming
 * our device ID must never suppress a remote memory or delete a local row.
 */
export function isSelfOriginatedEnterpriseMemory(
  deviceId: string,
  remoteId: string,
  acknowledgedRemoteId: string | null,
  acknowledgedLocalId: number | null,
): boolean {
  // Only the local acknowledgement table is authoritative here. Origin
  // metadata is supplied by other writers and must never prove ownership.
  if (!deviceId || !acknowledgedRemoteId || acknowledgedRemoteId !== remoteId
    || acknowledgedLocalId === null || !Number.isSafeInteger(acknowledgedLocalId)
    || acknowledgedLocalId <= 0) {
    return false;
  }
  return remoteId === deriveEnterpriseMemoryId(deviceId, acknowledgedLocalId);
}

/**
 * Separate durable queue for the enterprise Postgres protocol. It deliberately
 * does not reuse SyncHub's outbox: the two cloud destinations have independent
 * acknowledgement, conflict and deletion semantics.
 */
export function installEnterpriseMemorySyncSchema(db: Database, localProject: string, remoteProjectId = 'test-project', remoteBaseUrl = 'https://enterprise.test'): void {
  db.exec([
    'CREATE TABLE IF NOT EXISTS enterprise_memory_sync_state (',
    '  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),',
    "  cursor TEXT NOT NULL DEFAULT '0',",
    '  local_project TEXT NOT NULL,',
    '  remote_project_id TEXT NOT NULL,',
    '  remote_base_url TEXT NOT NULL,',
    '  applying_remote INTEGER NOT NULL DEFAULT 0 CHECK (applying_remote IN (0, 1)),',
    '  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))',
    ');',
    'CREATE TABLE IF NOT EXISTS enterprise_memory_sync_ack (',
    '  local_id INTEGER PRIMARY KEY,',
    '  revision INTEGER NOT NULL,',
    '  remote_id TEXT NOT NULL UNIQUE,',
    '  source_sync_rev TEXT',
    ');',
    'CREATE TABLE IF NOT EXISTS enterprise_memory_outbox (',
    '  local_id INTEGER PRIMARY KEY,',
    "  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),",
    '  revision INTEGER NOT NULL,',
    '  project TEXT NOT NULL,',
    '  remote_id TEXT,',
    '  source_sync_rev TEXT,',
    '  updated_at_epoch INTEGER NOT NULL,',
    '  blocked_reason TEXT',
    ');',
  ].join('\n'));

  const stateColumns = db.prepare('PRAGMA table_info(enterprise_memory_sync_state)').all() as Array<{ name: string }>;
  if (!stateColumns.some(column => column.name === 'enabled')) {
    db.exec('ALTER TABLE enterprise_memory_sync_state ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))');
  }
  if (!stateColumns.some(column => column.name === 'remote_project_id')) {
    db.exec("ALTER TABLE enterprise_memory_sync_state ADD COLUMN remote_project_id TEXT NOT NULL DEFAULT ''");
  }
  if (!stateColumns.some(column => column.name === 'remote_base_url')) {
    db.exec("ALTER TABLE enterprise_memory_sync_state ADD COLUMN remote_base_url TEXT NOT NULL DEFAULT ''");
  }

  const existing = db.prepare(
    'SELECT local_project, remote_project_id, remote_base_url, cursor FROM enterprise_memory_sync_state WHERE singleton = 1',
  ).get() as { local_project: string; remote_project_id: string; remote_base_url: string; cursor: string } | undefined;
  if (existing && existing.local_project !== localProject) {
    throw new Error('Enterprise sync local project changed; disable and explicitly reconfigure this project before continuing');
  }
  if (existing && (!existing.remote_project_id || !existing.remote_base_url)) {
    const ackCount = (db.prepare('SELECT COUNT(*) AS count FROM enterprise_memory_sync_ack').get() as { count: number }).count;
    const outboxCount = (db.prepare('SELECT COUNT(*) AS count FROM enterprise_memory_outbox').get() as { count: number }).count;
    if (existing.cursor !== '0' || ackCount > 0 || outboxCount > 0) {
      throw new Error('Enterprise sync remote scope cannot be inferred from existing state; explicitly reset or migrate the local sync state');
    }
    db.prepare('UPDATE enterprise_memory_sync_state SET remote_project_id = ?, remote_base_url = ? WHERE singleton = 1')
      .run(remoteProjectId, remoteBaseUrl);
  } else if (existing && (existing.remote_project_id !== remoteProjectId || existing.remote_base_url !== remoteBaseUrl)) {
    throw new Error('Enterprise sync remote project or server changed; explicitly reset or migrate the local sync state');
  }
  db.prepare(
    'INSERT OR IGNORE INTO enterprise_memory_sync_state (singleton, cursor, local_project, remote_project_id, remote_base_url, applying_remote, enabled) VALUES (1, ?, ?, ?, ?, 0, 1)',
  ).run('0', localProject, remoteProjectId, remoteBaseUrl);
  db.prepare('UPDATE enterprise_memory_sync_state SET enabled = 1 WHERE singleton = 1').run();

  db.exec([
    'DROP TRIGGER IF EXISTS enterprise_memory_observations_ai;',
    'DROP TRIGGER IF EXISTS enterprise_memory_observations_au;',
    'DROP TRIGGER IF EXISTS enterprise_memory_observations_ad;',
    'CREATE TRIGGER enterprise_memory_observations_ai',
    'AFTER INSERT ON observations',
    'WHEN NEW.origin_device_id IS NULL AND NEW.origin_local_id IS NULL',
    '  AND NEW.project = (SELECT local_project FROM enterprise_memory_sync_state WHERE singleton = 1)',
    '  AND (SELECT applying_remote FROM enterprise_memory_sync_state WHERE singleton = 1) = 0 AND (SELECT enabled FROM enterprise_memory_sync_state WHERE singleton = 1) = 1',
    'BEGIN',
    '  INSERT INTO enterprise_memory_outbox (local_id, operation, revision, project, remote_id, source_sync_rev, updated_at_epoch, blocked_reason)',
    "  VALUES (NEW.id, 'upsert', COALESCE((SELECT revision FROM enterprise_memory_outbox WHERE local_id = NEW.id), (SELECT revision FROM enterprise_memory_sync_ack WHERE local_id = NEW.id), 0) + 1, NEW.project, NULL, NEW.sync_rev, CAST(strftime('%s', 'now') AS INTEGER) * 1000, NULL)",
    '  ON CONFLICT(local_id) DO UPDATE SET operation = \'upsert\', revision = enterprise_memory_outbox.revision + 1, project = excluded.project, remote_id = NULL, source_sync_rev = excluded.source_sync_rev, updated_at_epoch = excluded.updated_at_epoch, blocked_reason = NULL;',
    'END;',
    'CREATE TRIGGER enterprise_memory_observations_au',
    'AFTER UPDATE OF project, text, type, title, subtitle, facts, narrative, concepts, files_read, files_modified, metadata ON observations',
    'WHEN OLD.origin_device_id IS NULL AND NEW.origin_device_id IS NULL',
    '  AND (OLD.project = (SELECT local_project FROM enterprise_memory_sync_state WHERE singleton = 1) OR NEW.project = (SELECT local_project FROM enterprise_memory_sync_state WHERE singleton = 1))',
    '  AND (SELECT applying_remote FROM enterprise_memory_sync_state WHERE singleton = 1) = 0 AND (SELECT enabled FROM enterprise_memory_sync_state WHERE singleton = 1) = 1',
    'BEGIN',
    '  INSERT INTO enterprise_memory_outbox (local_id, operation, revision, project, remote_id, source_sync_rev, updated_at_epoch, blocked_reason)',
    "  VALUES (NEW.id, CASE WHEN NEW.project = (SELECT local_project FROM enterprise_memory_sync_state WHERE singleton = 1) THEN 'upsert' ELSE 'delete' END, COALESCE((SELECT revision FROM enterprise_memory_outbox WHERE local_id = NEW.id), (SELECT revision FROM enterprise_memory_sync_ack WHERE local_id = NEW.id), 0) + 1, NEW.project, NULL, NEW.sync_rev, CAST(strftime('%s', 'now') AS INTEGER) * 1000, NULL)",
    "  ON CONFLICT(local_id) DO UPDATE SET operation = excluded.operation, revision = enterprise_memory_outbox.revision + 1, project = excluded.project, remote_id = NULL, source_sync_rev = excluded.source_sync_rev, updated_at_epoch = excluded.updated_at_epoch, blocked_reason = NULL;",
    'END;',
    'CREATE TRIGGER enterprise_memory_observations_ad',
    'AFTER DELETE ON observations',
    'WHEN (OLD.project = (SELECT local_project FROM enterprise_memory_sync_state WHERE singleton = 1))',
    '  AND (SELECT applying_remote FROM enterprise_memory_sync_state WHERE singleton = 1) = 0 AND (SELECT enabled FROM enterprise_memory_sync_state WHERE singleton = 1) = 1',
    'BEGIN',
    '  INSERT INTO enterprise_memory_outbox (local_id, operation, revision, project, remote_id, source_sync_rev, updated_at_epoch, blocked_reason)',
    "  VALUES (OLD.id, 'delete', COALESCE((SELECT revision FROM enterprise_memory_outbox WHERE local_id = OLD.id), (SELECT revision FROM enterprise_memory_sync_ack WHERE local_id = OLD.id), 0) + 1, OLD.project, CASE WHEN OLD.origin_device_id LIKE 'enterprise:%' THEN OLD.origin_local_id ELSE NULL END, OLD.sync_rev, CAST(strftime('%s', 'now') AS INTEGER) * 1000, NULL)",
    "  ON CONFLICT(local_id) DO UPDATE SET operation = 'delete', revision = enterprise_memory_outbox.revision + 1, project = excluded.project, remote_id = COALESCE(excluded.remote_id, enterprise_memory_outbox.remote_id), source_sync_rev = excluded.source_sync_rev, updated_at_epoch = excluded.updated_at_epoch, blocked_reason = NULL;",
    'END;',
  ].join('\n'));

  db.prepare([
    'INSERT OR IGNORE INTO enterprise_memory_outbox',
    '(local_id, operation, revision, project, remote_id, source_sync_rev, updated_at_epoch, blocked_reason)',
    "SELECT o.id, 'upsert', COALESCE(a.revision, 0) + 1, o.project, NULL, o.sync_rev, o.created_at_epoch, NULL",
    'FROM observations o',
    'LEFT JOIN enterprise_memory_sync_ack a ON a.local_id = o.id',
    'WHERE o.project = ? AND o.origin_device_id IS NULL',
    '  AND (a.local_id IS NULL OR a.source_sync_rev IS NOT o.sync_rev)',
  ].join('\n')).run(localProject);
}

export function disableEnterpriseMemorySync(db: Database): void {
  const exists = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'enterprise_memory_sync_state'",
  ).get() as { present: number } | undefined;
  if (!exists) return;
  const columns = db.prepare('PRAGMA table_info(enterprise_memory_sync_state)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'enabled')) {
    db.exec('ALTER TABLE enterprise_memory_sync_state ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1))');
  }
  db.exec([
    'DROP TRIGGER IF EXISTS enterprise_memory_observations_ai;',
    'DROP TRIGGER IF EXISTS enterprise_memory_observations_au;',
    'DROP TRIGGER IF EXISTS enterprise_memory_observations_ad;',
  ].join('\n'));
  db.prepare('UPDATE enterprise_memory_sync_state SET enabled = 0, applying_remote = 0 WHERE singleton = 1').run();
}

export function enterpriseMemorySyncConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): EnterpriseMemorySyncConfig | null {
  const baseUrl = env.CLAUDE_MEM_ENTERPRISE_SYNC_URL?.trim();
  const apiKey = env.CLAUDE_MEM_ENTERPRISE_SYNC_API_KEY?.trim();
  const projectId = env.CLAUDE_MEM_ENTERPRISE_SYNC_PROJECT_ID?.trim();
  const localProject = env.CLAUDE_MEM_ENTERPRISE_SYNC_LOCAL_PROJECT?.trim();
  if (!baseUrl && !apiKey && !projectId && !localProject) return null;
  if (!baseUrl || !apiKey || !projectId || !localProject) return null;

  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return {
      baseUrl: parsed.toString().replace(/\/+$/, ''),
      apiKey,
      projectId,
      localProject: path.resolve(localProject),
      intervalMs: 15_000,
    };
  } catch {
    return null;
  }
}

export class EnterpriseMemorySync {
  private running = false;
  private syncing = false;
  private pulling = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private streamAbort: AbortController | null = null;
  private lastSuccessAt: number | null = null;
  private lastError: string | null = null;
  private retryDelayMs = 15_000;
  private nextRetryAt = 0;

  constructor(
    private readonly db: Database,
    private readonly sessionStore: SessionStore,
    private readonly deviceId: string,
    private readonly config: EnterpriseMemorySyncConfig,
    private readonly chromaSync: ChromaSync | null = null,
  ) {
    if (!deviceId) throw new Error('Enterprise memory sync requires a stable local device ID');
    installEnterpriseMemorySyncSchema(db, config.localProject, config.projectId, config.baseUrl);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => { void this.syncOnce(); }, this.config.intervalMs ?? 15_000);
    this.timer.unref?.();
    void this.syncOnce();
    void this.listenForChanges();
    logger.info('DB', 'Enterprise memory sync started', {
      projectId: this.config.projectId,
    });
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.streamAbort?.abort();
    this.streamAbort = null;
    disableEnterpriseMemorySync(this.db);
  }

  status(): Record<string, unknown> {
    const state = this.db.prepare(
      'SELECT cursor FROM enterprise_memory_sync_state WHERE singleton = 1',
    ).get() as { cursor: string } | undefined;
    const counts = this.db.prepare(
      "SELECT COUNT(*) AS pending, SUM(CASE WHEN blocked_reason IS NOT NULL THEN 1 ELSE 0 END) AS blocked FROM enterprise_memory_outbox",
    ).get() as { pending: number; blocked: number | null };
    return {
      configured: true,
      running: this.running,
      projectId: this.config.projectId,
      cursor: state?.cursor ?? '0',
      pending: counts.pending ?? 0,
      blocked: counts.blocked ?? 0,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      retryInMs: Math.max(0, this.nextRetryAt - Date.now()),
    };
  }

  private endpoint(pathname: string): string {
    return this.config.baseUrl + pathname;
  }

  private authHeaders(accept = 'application/json'): Record<string, string> {
    return {
      Authorization: 'Bearer ' + this.config.apiKey,
      Accept: accept,
      'Content-Type': 'application/json',
    };
  }

  private async syncOnce(): Promise<void> {
    if (!this.running || this.syncing || Date.now() < this.nextRetryAt) return;
    this.syncing = true;
    try {
      await this.pushPending();
      await this.pullChanges(true);
      this.lastSuccessAt = Date.now();
      this.lastError = null;
      this.nextRetryAt = 0;
      this.retryDelayMs = 15_000;
    } catch (error) {
      this.recordFailure(error);
      logger.warn('DB', 'Enterprise memory sync pass failed', {
        projectId: this.config.projectId,
        error: this.lastError,
      });
    } finally {
      this.syncing = false;
    }
  }

  private recordFailure(error: unknown): void {
    this.lastError = error instanceof Error ? error.message : 'sync_failed';
    this.nextRetryAt = Date.now() + this.retryDelayMs;
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, 5 * 60_000);
  }

  private async pushPending(): Promise<void> {
    const rows = this.db.prepare([
      'SELECT e.local_id, e.operation, e.revision, e.project, e.remote_id, e.source_sync_rev, e.blocked_reason,',
      '       o.id AS observation_id, o.memory_session_id, o.project AS observation_project, o.text, o.type,',
      '       o.title, o.subtitle, o.facts, o.narrative, o.concepts, o.files_read, o.files_modified,',
      '       o.prompt_number, o.discovery_tokens, o.agent_type, o.agent_id, o.metadata, o.created_at,',
      '       o.created_at_epoch, o.generated_by_model',
      'FROM enterprise_memory_outbox e',
      'LEFT JOIN observations o ON o.id = e.local_id',
      'WHERE e.blocked_reason IS NULL',
      'ORDER BY e.updated_at_epoch ASC',
      'LIMIT 100',
    ].join('\n')).all() as OutboxRow[];

    const upserts: Array<{ row: OutboxRow; record: RemoteObservation }> = [];
    const deletes: OutboxRow[] = [];
    for (const row of rows) {
      if (row.operation === 'delete' || row.observation_id == null) {
        deletes.push(row);
        continue;
      }
      if (row.observation_project !== this.config.localProject) {
        deletes.push({ ...row, operation: 'delete', remote_id: row.remote_id });
        continue;
      }
      const remoteId = deriveEnterpriseMemoryId(this.deviceId, row.local_id);
      const localMemory = {
        type: row.type ?? 'memory',
        title: redactLocalProjectPath(row.title, this.config.localProject),
        subtitle: redactLocalProjectPath(row.subtitle, this.config.localProject),
        text: redactLocalProjectPath(row.text, this.config.localProject),
        narrative: redactLocalProjectPath(row.narrative, this.config.localProject),
        facts: jsonArray(row.facts).map(fact => redactLocalProjectPath(fact, this.config.localProject) ?? ''),
        concepts: jsonArray(row.concepts),
        files_read: projectRelativePaths(row.files_read, this.config.localProject),
        files_modified: projectRelativePaths(row.files_modified, this.config.localProject),
        prompt_number: row.prompt_number,
        discovery_tokens: row.discovery_tokens,
        agent_type: row.agent_type,
        agent_id: row.agent_id,
        generated_by_model: row.generated_by_model,
      };
      const record: RemoteObservation = {
        id: remoteId,
        kind: row.type ?? 'memory',
        content: remoteContent(row, this.config.localProject),
        metadata: {
          enterpriseSync: {
            schemaVersion: 1,
            originDeviceId: this.deviceId,
            originLocalId: String(row.local_id),
          },
          localMemory,
        },
        createdAt: new Date(row.created_at_epoch ?? Date.now()).toISOString(),
      };
      upserts.push({ row, record });
    }

    if (upserts.length > 0) {
      const response = await fetch(this.endpoint('/v1/projects/' + encodeURIComponent(this.config.projectId) + '/memories/sync'), {
        method: 'POST',
        headers: this.authHeaders(),
        body: JSON.stringify({ records: upserts.map(item => item.record) }),
      });
      if (!response.ok) throw new Error('enterprise_push_http_' + response.status);
      const body = await response.json() as { results?: Array<{ id: string; outcome: string }> };
      if (!Array.isArray(body.results)) throw new Error('enterprise_push_invalid_response');
      const outcomes = new Map(body.results.map(item => [item.id, item.outcome]));
      for (const item of upserts) {
        const outcome = outcomes.get(item.record.id);
        if (outcome === 'conflict') {
          this.db.prepare(
            "UPDATE enterprise_memory_outbox SET blocked_reason = 'remote_conflict' WHERE local_id = ? AND revision = ?",
          ).run(item.row.local_id, item.row.revision);
          continue;
        }
        if (outcome !== 'created' && outcome !== 'unchanged') {
          throw new Error('enterprise_push_missing_result');
        }
        this.acknowledgeUpsert(item.row, item.record.id);
      }
    }

    for (const row of deletes) {
      const remoteId = row.remote_id ?? deriveEnterpriseMemoryId(this.deviceId, row.local_id);
      const response = await fetch(this.endpoint('/v1/memories/' + encodeURIComponent(remoteId)), {
        method: 'DELETE',
        headers: this.authHeaders(),
      });
      if (!response.ok && response.status !== 404) {
        throw new Error('enterprise_delete_http_' + response.status);
      }
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM enterprise_memory_sync_ack WHERE local_id = ?').run(row.local_id);
        this.db.prepare('DELETE FROM enterprise_memory_outbox WHERE local_id = ? AND revision = ?')
          .run(row.local_id, row.revision);
      })();
    }
  }

  private acknowledgeUpsert(row: OutboxRow, remoteId: string): void {
    this.db.transaction(() => {
      this.db.prepare([
        'INSERT INTO enterprise_memory_sync_ack (local_id, revision, remote_id, source_sync_rev)',
        'VALUES (?, ?, ?, ?)',
        'ON CONFLICT(local_id) DO UPDATE SET revision = MAX(enterprise_memory_sync_ack.revision, excluded.revision),',
        'remote_id = excluded.remote_id, source_sync_rev = excluded.source_sync_rev',
      ].join('\n')).run(row.local_id, row.revision, remoteId, row.source_sync_rev);
      this.db.prepare('DELETE FROM enterprise_memory_outbox WHERE local_id = ? AND revision = ?')
        .run(row.local_id, row.revision);
    })();
  }

  private async pullChanges(insideSyncPass = false): Promise<void> {
    if (!this.running || this.pulling || (!insideSyncPass && this.syncing) || Date.now() < this.nextRetryAt) return;
    this.pulling = true;
    try {
      for (let page = 0; page < 10; page += 1) {
        const state = this.db.prepare(
          'SELECT cursor FROM enterprise_memory_sync_state WHERE singleton = 1',
        ).get() as { cursor: string } | undefined;
        const cursor = state?.cursor ?? '0';
        const response = await fetch(this.endpoint('/v1/changes?after=' + encodeURIComponent(cursor) + '&limit=100'), {
          headers: this.authHeaders(),
        });
        if (!response.ok) throw new Error('enterprise_pull_http_' + response.status);
        const body = await response.json() as {
          changes?: EnterpriseChange[];
          nextCursor?: string;
          hasMore?: boolean;
        };
        const changes = Array.isArray(body.changes) ? body.changes : [];
        const nextCursor = typeof body.nextCursor === 'string' ? body.nextCursor : cursor;
        if (!/^[0-9]{1,19}$/.test(nextCursor)) throw new Error('enterprise_pull_invalid_cursor');
        if (changes.length > 0 || nextCursor !== cursor) {
          await this.applyRemoteChanges(changes, nextCursor);
        }
        if (!body.hasMore || changes.length === 0) break;
      }
    } finally {
      this.pulling = false;
    }
  }

  private async applyRemoteChanges(changes: EnterpriseChange[], nextCursor: string): Promise<void> {
    const localProject = this.config.localProject;
    const hasUpserts = changes.some(change => change.operation === 'upsert');
    const memorySessionId = hasUpserts ? this.sessionStore.getOrCreateManualSession(localProject) : null;
    const chromaUpserts: ChromaApply[] = [];
    const chromaDeletes: number[] = [];
    const changedProjects = new Set<string>();
    const now = Date.now();

    this.db.transaction(() => {
      this.db.prepare(
        'UPDATE enterprise_memory_sync_state SET applying_remote = 1 WHERE singleton = 1',
      ).run();

      for (const change of changes) {
        const record = jsonObject(change.record);
        const remoteId = stringValue(record.id, change.observationId);
        const metadata = jsonObject(record.metadata);
        // This local acknowledgement is the proof that this device owns
        // the native row. Server record metadata is caller-controlled.
        const acknowledged = this.db.prepare(
          'SELECT local_id, remote_id FROM enterprise_memory_sync_ack WHERE remote_id = ?',
        ).get(remoteId) as { local_id: number; remote_id: string } | undefined;
        const selfOriginated = isSelfOriginatedEnterpriseMemory(
          this.deviceId,
          remoteId,
          acknowledged?.remote_id ?? null,
          acknowledged?.local_id ?? null,
        );

        if (change.operation === 'delete') {
          if (selfOriginated) {
            const localId = acknowledged!.local_id;
            const deleted = this.db.prepare(
              'DELETE FROM observations WHERE id = ? AND project = ? AND origin_device_id IS NULL',
            ).run(localId, localProject);
            if (deleted.changes > 0) chromaDeletes.push(localId);
            this.db.prepare('DELETE FROM enterprise_memory_sync_ack WHERE local_id = ?').run(localId);
            this.db.prepare('DELETE FROM enterprise_memory_outbox WHERE local_id = ?').run(localId);
            changedProjects.add(localProject);
          } else {
            const enterpriseOrigin = 'enterprise:' + change.teamId;
            const existing = this.db.prepare(
              'SELECT id FROM observations WHERE origin_device_id = ? AND origin_local_id = ?',
            ).get(enterpriseOrigin, remoteId) as { id: number } | undefined;
            this.db.prepare(
              'DELETE FROM observations WHERE origin_device_id = ? AND origin_local_id = ?',
            ).run(enterpriseOrigin, remoteId);
            if (existing) {
              chromaDeletes.push(existing.id);
              this.db.prepare('DELETE FROM enterprise_memory_outbox WHERE local_id = ?').run(existing.id);
              changedProjects.add(localProject);
            }
          }
          continue;
        }

        if (selfOriginated) continue;
        if (!memorySessionId) continue;

        const localMemory = jsonObject(metadata.localMemory);
        const kind = stringValue(record.kind, stringValue(localMemory.type, 'memory'));
        const content = stringValue(record.content, '');
        const title = stringValue(localMemory.title, kind);
        const subtitle = nullableString(localMemory.subtitle);
        const text = nullableString(localMemory.text) ?? content;
        const narrative = nullableString(localMemory.narrative) ?? content;
        const facts = jsonArray(localMemory.facts);
        const concepts = jsonArray(localMemory.concepts);
        const filesRead = jsonArray(localMemory.files_read);
        const filesModified = jsonArray(localMemory.files_modified);
        const createdEpoch = createdAtEpoch(record.createdAt, change.createdAt);
        const createdIso = new Date(createdEpoch).toISOString();
        const contentHash = createHash('sha256').update('enterprise:' + remoteId).digest('hex');
        const enterpriseOrigin = 'enterprise:' + change.teamId;
        const storedMetadata = JSON.stringify(metadata);
        const promptNumber = typeof localMemory.prompt_number === 'number' ? localMemory.prompt_number : null;
        const discoveryTokens = numberValue(localMemory.discovery_tokens, 0);
        const agentType = nullableString(localMemory.agent_type);
        const agentId = nullableString(localMemory.agent_id);
        const generatedByModel = nullableString(localMemory.generated_by_model);

        const saved = this.db.prepare([
          'INSERT INTO observations (',
          'memory_session_id, project, text, type, title, subtitle, facts, narrative, concepts,',
          'files_read, files_modified, prompt_number, discovery_tokens, agent_type, agent_id,',
          'content_hash, created_at, created_at_epoch, generated_by_model, metadata,',
          'origin_device_id, origin_local_id, sync_rev, synced_at',
          ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'ON CONFLICT(origin_device_id, origin_local_id) WHERE origin_device_id IS NOT NULL DO UPDATE SET',
          'memory_session_id = excluded.memory_session_id, project = excluded.project, text = excluded.text,',
          'type = excluded.type, title = excluded.title, subtitle = excluded.subtitle, facts = excluded.facts,',
          'narrative = excluded.narrative, concepts = excluded.concepts, files_read = excluded.files_read,',
          'files_modified = excluded.files_modified, prompt_number = excluded.prompt_number,',
          'discovery_tokens = excluded.discovery_tokens, agent_type = excluded.agent_type, agent_id = excluded.agent_id,',
          'content_hash = excluded.content_hash, created_at = excluded.created_at, created_at_epoch = excluded.created_at_epoch,',
          'generated_by_model = excluded.generated_by_model, metadata = excluded.metadata, sync_rev = excluded.sync_rev, synced_at = excluded.synced_at',
          'RETURNING id',
        ].join('\n')).all(
          memorySessionId,
          localProject,
          text,
          kind,
          title,
          subtitle,
          JSON.stringify(facts),
          narrative,
          JSON.stringify(concepts),
          JSON.stringify(filesRead),
          JSON.stringify(filesModified),
          promptNumber,
          discoveryTokens,
          agentType,
          agentId,
          contentHash,
          createdIso,
          createdEpoch,
          generatedByModel,
          storedMetadata,
          enterpriseOrigin,
          remoteId,
          '1',
          now,
        )[0] as { id: number } | undefined;

        if (saved) {
          chromaUpserts.push({
            id: saved.id,
            memorySessionId,
            project: localProject,
            observation: {
              type: kind,
              title,
              subtitle,
              facts,
              narrative,
              concepts,
              files_read: filesRead,
              files_modified: filesModified,
              agent_type: agentType,
              agent_id: agentId,
              metadata,
              text,
            } as ParsedObservation & { text?: string | null },
            promptNumber: promptNumber ?? 0,
            createdAtEpoch: createdEpoch,
          });
          changedProjects.add(localProject);
        }
      }

      this.db.prepare(
        'UPDATE enterprise_memory_sync_state SET cursor = ?, applying_remote = 0 WHERE singleton = 1',
      ).run(nextCursor);
    })();

    for (const id of chromaDeletes) {
      try { await this.chromaSync?.deleteRowDocuments('observation', id); }
      catch (error) {
        logger.warn('DB', 'Local vector cleanup remains pending', {
          observationId: id,
          error: error instanceof Error ? error.message : 'chroma_delete_failed',
        });
      }
    }
    for (const item of chromaUpserts) {
      try {
        await this.chromaSync?.syncObservation(
          item.id,
          item.memorySessionId,
          item.project,
          item.observation,
          item.promptNumber,
          item.createdAtEpoch,
          undefined,
          true,
        );
      } catch (error) {
        logger.warn('DB', 'Local vector indexing remains pending', {
          observationId: item.id,
          error: error instanceof Error ? error.message : 'chroma_index_failed',
        });
      }
    }
    if (changedProjects.size > 0) {
      emitContextInvalidation({ projects: [...changedProjects] }, 'enterpriseMemorySync');
    }
  }

  private async listenForChanges(): Promise<void> {
    while (this.running) {
      const controller = new AbortController();
      this.streamAbort = controller;
      try {
        const state = this.db.prepare(
          'SELECT cursor FROM enterprise_memory_sync_state WHERE singleton = 1',
        ).get() as { cursor: string } | undefined;
        const cursor = state?.cursor ?? '0';
        const response = await fetch(
          this.endpoint('/v1/changes/stream?after=' + encodeURIComponent(cursor)),
          { headers: this.authHeaders('text/event-stream'), signal: controller.signal },
        );
        if (!response.ok || !response.body) {
          this.recordFailure(new Error('enterprise_stream_http_' + response.status));
          await new Promise(resolve => setTimeout(resolve, this.retryDelayMs));
          continue;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (this.running) {
          const result = await reader.read();
          if (result.done) break;
          buffer += decoder.decode(result.value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const eventLine = frame.split(/\r?\n/).find(line => line.startsWith('event:'));
            const eventName = eventLine ? eventLine.slice(6).trim() : '';
            if (eventName === 'ready' || eventName === 'advance') {
              await this.pullChanges();
            } else if (eventName === 'auth_revoked') {
              this.recordFailure(new Error('enterprise_stream_authorization_revoked'));
              controller.abort();
              break;
            } else if (eventName === 'reconnect') {
              controller.abort();
              break;
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch (error) {
        if (this.running && !controller.signal.aborted) {
          this.recordFailure(error);
        }
      } finally {
        if (this.streamAbort === controller) this.streamAbort = null;
      }
      if (this.running) await new Promise(resolve => setTimeout(resolve, this.retryDelayMs));
    }
  }
}
