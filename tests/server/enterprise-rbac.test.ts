// SPDX-License-Identifier: Apache-2.0
//
// Enterprise RBAC is deliberately tested at the Postgres auth middleware
// boundary: every protected route relies on this verified identity/scope.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import express from 'express';
import http from 'node:http';
import pg from 'pg';
import { requirePostgresServerAuth } from '../../src/server/middleware/postgres-auth.js';
import { apiKeyPrefix } from '../../src/server/auth/api-key-hash.js';
import { bootstrapServerPostgresSchema } from '../../src/storage/postgres/schema.js';
import { createIsolatedSchema, dropSchema, newApiKey, poolForSchema } from '../sdk/pg-isolation.js';

const databaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe.skipIf(!databaseUrl)('strict enterprise Postgres RBAC', () => {
  let pool: pg.Pool;
  let schema: string;
  let server: http.Server;
  let port: number;
  let previousRbac: string | undefined;
  let teamId: string;
  let projectId: string;
  let userId: string;
  let rawKey: string;

  beforeEach(async () => {
    previousRbac = process.env.CLAUDE_MEM_ENTERPRISE_RBAC;
    process.env.CLAUDE_MEM_ENTERPRISE_RBAC = '1';
    schema = await createIsolatedSchema(databaseUrl!, 'cm_enterprise_rbac');
    pool = poolForSchema(databaseUrl!, schema);
    await bootstrapServerPostgresSchema(pool, 'off');

    teamId = crypto.randomUUID();
    projectId = crypto.randomUUID();
    userId = crypto.randomUUID();
    await pool.query('INSERT INTO enterprise_users (id, email, display_name) VALUES ($1, $2, $3)', [
      userId, 'rbac-user@example.test', 'RBAC User',
    ]);
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, 'RBAC Team']);
    await pool.query("INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'member')", [teamId, userId]);
    await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3)', [
      projectId, teamId, 'RBAC Project',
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

    const app = express();
    app.use(express.json());
    app.get('/read', requirePostgresServerAuth(pool, { authMode: 'api-key', requiredScopes: ['memories:read'] }),
      (req, res) => res.json({ userId: req.authContext?.userId, teamRole: req.authContext?.teamRole, projectRole: req.authContext?.projectRole }));
    app.post('/write', requirePostgresServerAuth(pool, { authMode: 'api-key', requiredScopes: ['memories:write'] }),
      (_req, res) => res.status(204).send());
    app.get('/local-dev', requirePostgresServerAuth(pool, {
      authMode: 'local-dev', allowLocalDevBypass: true, localDevTeamId: teamId,
    }), (_req, res) => res.json({ bypassed: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected ephemeral TCP port');
    port = address.port;
  });

  afterEach(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (pool) await pool.end();
    if (schema) await dropSchema(databaseUrl!, schema);
    if (previousRbac === undefined) delete process.env.CLAUDE_MEM_ENTERPRISE_RBAC;
    else process.env.CLAUDE_MEM_ENTERPRISE_RBAC = previousRbac;
  });

  const request = (path: string, method = 'GET') => fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${rawKey}` },
  });

  it('binds the request identity to the verified key actor and both memberships', async () => {
    const response = await request('/read');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId, teamRole: 'member', projectRole: 'member' });
  });

  it('rejects write access when either team or project membership is viewer', async () => {
    await pool.query("UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2", [projectId, userId]);
    const response = await request('/write', 'POST');
    expect(response.status).toBe(403);
  });


  it('rejects writes when the team role is viewer even if the project role is member', async () => {
    await pool.query("UPDATE team_members SET role = 'viewer' WHERE team_id = $1 AND user_id = $2", [teamId, userId]);
    const response = await request('/write', 'POST');
    expect(response.status).toBe(403);
  });

  it('does not allow loopback local-dev bypass in strict enterprise mode', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/local-dev`);
    expect(response.status).toBe(401);
  });

  it('rejects a key whose actor is no longer a team member', async () => {
    await pool.query('DELETE FROM team_members WHERE team_id = $1 AND user_id = $2', [teamId, userId]);
    const response = await request('/read');
    expect(response.status).toBe(403);
  });

  it('rejects a key whose actor lacks membership in its bound project', async () => {
    await pool.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [projectId, userId]);
    const response = await request('/read');
    expect(response.status).toBe(403);
  });

  it('rejects suspended enterprise users immediately', async () => {
    await pool.query("UPDATE enterprise_users SET status = 'suspended' WHERE id = $1", [userId]);
    const response = await request('/read');
    expect(response.status).toBe(403);
  });

  it('rejects team-scoped keys when strict project-bound RBAC is enabled', async () => {
    const teamKey = newApiKey();
    await pool.query(
      `INSERT INTO api_keys (id, key_hash, key_prefix, team_id, project_id, actor_id, scopes)
       VALUES ($1, $2, $3, $4, NULL, $5, $6::jsonb)`,
      [crypto.randomUUID(), teamKey.hash, apiKeyPrefix(teamKey.raw), teamId, userId, JSON.stringify(['memories:read'])],
    );
    const response = await fetch(`http://127.0.0.1:${port}/read`, {
      headers: { Authorization: `Bearer ${teamKey.raw}` },
    });
    expect(response.status).toBe(403);
  });
});
