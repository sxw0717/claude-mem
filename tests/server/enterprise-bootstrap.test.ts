// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import pg from 'pg';
import { Server } from '../../src/services/server/Server.js';
import { ServerV1PostgresRoutes } from '../../src/server/routes/v1/ServerV1PostgresRoutes.js';
import { DisabledServerQueueManager } from '../../src/server/runtime/types.js';
import { bootstrapServerPostgresSchema } from '../../src/storage/postgres/schema.js';
import { verifyRawKeyAgainstStoredHashAsync } from '../../src/server/auth/api-key-hash.js';
import { createIsolatedSchema, dropSchema, poolForSchema } from '../sdk/pg-isolation.js';

const databaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe.skipIf(!databaseUrl)('enterprise first-admin bootstrap endpoint', () => {
  let pool: pg.Pool;
  let schema: string;
  let server: Server;
  let port: number;
  let previousToken: string | undefined;

  beforeEach(async () => {
    previousToken = process.env.CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN;
    process.env.CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN = 'test-only-enterprise-bootstrap-token-32chars';
    schema = await createIsolatedSchema(databaseUrl!, 'cm_enterprise_bootstrap');
    pool = poolForSchema(databaseUrl!, schema);
    await bootstrapServerPostgresSchema(pool, 'off');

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
    if (server) {
      try { await server.close(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') throw error;
      }
    }
    if (pool) await pool.end();
    if (schema) await dropSchema(databaseUrl!, schema);
    if (previousToken === undefined) delete process.env.CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN;
    else process.env.CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN = previousToken;
  });

  const provision = (token: string) => fetch(`http://127.0.0.1:${port}/v1/bootstrap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-enterprise-bootstrap-token': token },
    body: JSON.stringify({
      adminEmail: 'owner@example.test',
      adminName: 'First Owner',
      teamName: 'Engineering',
      projectName: 'Shared Memory',
    }),
  });

  it('rejects missing or incorrect out-of-band bootstrap token', async () => {
    expect((await provision('')).status).toBe(403);
    expect((await provision('incorrect-token')).status).toBe(403);
    expect((await pool.query('SELECT count(*)::int AS count FROM enterprise_users')).rows[0].count).toBe(0);
  });

  it('atomically provisions the first owner, team, project, memberships and one-time key', async () => {
    const response = await provision('test-only-enterprise-bootstrap-token-32chars');
    expect(response.status).toBe(201);
    const body = await response.json() as {
      admin: { id: string; email: string; role: string };
      team: { id: string };
      project: { id: string };
      apiKey: string;
    };
    expect(body.admin.email).toBe('owner@example.test');
    expect(body.admin.role).toBe('owner');

    const membership = await pool.query(
      `SELECT tm.role AS team_role, pm.role AS project_role
       FROM team_members tm
       JOIN project_members pm ON pm.user_id = tm.user_id
       WHERE tm.team_id = $1 AND tm.user_id = $2 AND pm.project_id = $3`,
      [body.team.id, body.admin.id, body.project.id],
    );
    expect(membership.rows).toEqual([{ team_role: 'owner', project_role: 'owner' }]);

    const key = await pool.query('SELECT key_hash, actor_id FROM api_keys WHERE team_id = $1 AND project_id = $2', [
      body.team.id, body.project.id,
    ]);
    expect(key.rows).toHaveLength(1);
    expect(key.rows[0].actor_id).toBe(body.admin.id);
    expect(await verifyRawKeyAgainstStoredHashAsync(body.apiKey, key.rows[0].key_hash)).toBe(true);

    const audit = await pool.query("SELECT action FROM audit_log WHERE team_id = $1", [body.team.id]);
    expect(audit.rows.map(row => row.action)).toContain('enterprise.bootstrap');

    expect((await provision('test-only-enterprise-bootstrap-token-32chars')).status).toBe(409);
  });

  it('allows only one winner when two first-admin requests race', async () => {
    const responses = await Promise.all([
      provision('test-only-enterprise-bootstrap-token-32chars'),
      provision('test-only-enterprise-bootstrap-token-32chars'),
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    const counts = await pool.query(`SELECT
      (SELECT count(*)::int FROM enterprise_users) AS users,
      (SELECT count(*)::int FROM teams) AS teams,
      (SELECT count(*)::int FROM projects) AS projects,
      (SELECT count(*)::int FROM api_keys) AS keys`);
    expect(counts.rows[0]).toEqual({ users: 1, teams: 1, projects: 1, keys: 1 });
  });
});
