// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import pg from 'pg';
import { Server } from '../../src/services/server/Server.js';
import { ServerV1PostgresRoutes } from '../../src/server/routes/v1/ServerV1PostgresRoutes.js';
import { DisabledServerQueueManager } from '../../src/server/runtime/types.js';
import { apiKeyPrefix } from '../../src/server/auth/api-key-hash.js';
import { bootstrapServerPostgresSchema } from '../../src/storage/postgres/schema.js';
import { createIsolatedSchema, dropSchema, newApiKey, poolForSchema } from '../sdk/pg-isolation.js';

const databaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe.skipIf(!databaseUrl)('enterprise shared-memory SSE stream', () => {
  let pool: pg.Pool;
  let schema: string;
  let server: Server;
  let port: number;
  let previousRbac: string | undefined;
  let controller: AbortController | null = null;
  let teamId: string;
  let projectId: string;
  let otherProjectId: string;
  let rawKey: string;

  beforeEach(async () => {
    previousRbac = process.env.CLAUDE_MEM_ENTERPRISE_RBAC;
    process.env.CLAUDE_MEM_ENTERPRISE_RBAC = '1';
    schema = await createIsolatedSchema(databaseUrl!, 'cm_enterprise_sse');
    pool = poolForSchema(databaseUrl!, schema);
    await bootstrapServerPostgresSchema(pool, 'off');

    teamId = crypto.randomUUID();
    projectId = crypto.randomUUID();
    otherProjectId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    await pool.query('INSERT INTO enterprise_users (id, email, display_name) VALUES ($1, $2, $3)', [
      userId, 'sse-user@example.test', 'SSE User',
    ]);
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, 'SSE Team']);
    await pool.query("INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'member')", [teamId, userId]);
    await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3), ($4, $5, $6)', [
      projectId, teamId, 'Authorized Project', otherProjectId, teamId, 'Other Project',
    ]);
    await pool.query("INSERT INTO project_members (project_id, team_id, user_id, role) VALUES ($1, $2, $3, 'member')", [
      projectId, teamId, userId,
    ]);

    const material = newApiKey();
    rawKey = material.raw;
    await pool.query(
      `INSERT INTO api_keys (id, key_hash, key_prefix, team_id, project_id, actor_id, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [crypto.randomUUID(), material.hash, apiKeyPrefix(rawKey), teamId, projectId, userId,
        JSON.stringify(['memories:read', 'memories:write'])],
    );

    server = new Server({
      getInitializationComplete: () => true,
      getMcpReady: () => true,
      onShutdown: () => Promise.resolve(),
      onRestart: () => Promise.resolve(),
      workerPath: '/test/worker.cjs',
      runtime: 'server-beta',
      getAiStatus: () => ({ provider: 'disabled', authMethod: 'api-key', lastInteraction: null }),
    });
    server.registerRoutes(new ServerV1PostgresRoutes({
      pool: pool as never,
      queueManager: new DisabledServerQueueManager('disabled in tests'),
      authMode: 'api-key',
    }));
    server.finalizeRoutes();
    await server.listen(0, '127.0.0.1');
    const address = server.getHttpServer()?.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });

  afterEach(async () => {
    controller?.abort();
    if (server) {
      try { await server.close(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') throw error;
      }
    }
    if (pool) await pool.end();
    if (schema) await dropSchema(databaseUrl!, schema);
    if (previousRbac === undefined) delete process.env.CLAUDE_MEM_ENTERPRISE_RBAC;
    else process.env.CLAUDE_MEM_ENTERPRISE_RBAC = previousRbac;
  });

  it('sends only scoped cursor wake-ups and leaves memory data to cursor pull', async () => {
    controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/v1/changes/stream?after=0`, {
      headers: { Authorization: `Bearer ${rawKey}`, Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const readChunk = async (): Promise<string> => {
      const result = await reader.read();
      if (result.done) return '';
      return decoder.decode(result.value);
    };
    const ready = await readChunk();
    expect(ready).toContain('event: ready');
    expect(ready).toContain('"after":"0"');

    await pool.query(
      'INSERT INTO observations (id, team_id, project_id, kind, content) VALUES ($1, $2, $3, $4, $5)',
      ['other-project-memory', teamId, otherProjectId, 'fact', 'must not wake this project key'],
    );
    await new Promise(resolve => setTimeout(resolve, 50));

    await pool.query(
      'INSERT INTO observations (id, team_id, project_id, kind, content) VALUES ($1, $2, $3, $4, $5)',
      ['authorized-project-memory', teamId, projectId, 'fact', 'wake the authorized project'],
    );
    const advance = await readChunk();
    expect(advance).toContain('event: advance');
    expect(advance).toContain('"cursor":"2"');
    expect(advance).not.toContain('"cursor":"1"');
    expect(advance).not.toContain('wake the authorized project');
  });
});
