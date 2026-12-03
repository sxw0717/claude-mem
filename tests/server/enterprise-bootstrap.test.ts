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

describe.skipIf(!databaseUrl)('enterprise bootstrap and existing-team claim endpoints', () => {
  let pool: pg.Pool;
  let schema: string;
  let server: Server;
  let port: number;
  let previousToken: string | undefined;
  let previousRbac: string | undefined;

  beforeEach(async () => {
    previousToken = process.env.CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN;
    previousRbac = process.env.CLAUDE_MEM_ENTERPRISE_RBAC;
    process.env.CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN = 'test-only-enterprise-bootstrap-token-32chars';
    process.env.CLAUDE_MEM_ENTERPRISE_RBAC = '1';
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
    if (previousRbac === undefined) delete process.env.CLAUDE_MEM_ENTERPRISE_RBAC;
    else process.env.CLAUDE_MEM_ENTERPRISE_RBAC = previousRbac;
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


  const claimExisting = (token: string, teamId: string, projectId: string) => fetch(
    `http://127.0.0.1:${port}/v1/enterprise/claim`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-enterprise-bootstrap-token': token },
      body: JSON.stringify({
        adminEmail: 'claimed-owner@example.test',
        adminName: 'Claimed Owner',
        teamId,
        projectId,
      }),
    },
  );

  it('rejects an existing-team claim without the out-of-band token', async () => {
    const teamId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, 'Existing Engineering']);
    await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3)', [
      projectId, teamId, 'Existing Memory',
    ]);

    expect((await claimExisting('', teamId, projectId)).status).toBe(403);
    expect((await claimExisting('incorrect-token', teamId, projectId)).status).toBe(403);
    expect((await pool.query('SELECT count(*)::int AS count FROM enterprise_users')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT completed_at FROM enterprise_bootstrap_state WHERE singleton = TRUE')).rows[0].completed_at).toBeNull();
  });

  it('claims one existing team/project atomically and issues a project-bound owner key', async () => {
    const teamId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const siblingProjectId = crypto.randomUUID();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, 'Existing Engineering']);
    await pool.query(
      'INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3), ($4, $2, $5)',
      [projectId, teamId, 'Existing Shared Memory', siblingProjectId, 'Existing Private Memory'],
    );

    const response = await claimExisting('test-only-enterprise-bootstrap-token-32chars', teamId, projectId);
    expect(response.status).toBe(201);
    const body = await response.json() as {
      admin: { id: string; email: string; role: string };
      team: { id: string };
      project: { id: string };
      apiKey: string;
    };
    expect(body.admin.email).toBe('claimed-owner@example.test');
    expect(body.admin.role).toBe('owner');
    expect(body.team.id).toBe(teamId);
    expect(body.project.id).toBe(projectId);

    const membership = await pool.query(
      `SELECT tm.role AS team_role, pm.role AS project_role
       FROM team_members tm
       JOIN project_members pm ON pm.team_id = tm.team_id AND pm.user_id = tm.user_id
       WHERE tm.team_id = $1 AND tm.user_id = $2 AND pm.project_id = $3`,
      [teamId, body.admin.id, projectId],
    );
    expect(membership.rows).toEqual([{ team_role: 'owner', project_role: 'owner' }]);

    const key = await pool.query(
      'SELECT key_hash, actor_id, project_id FROM api_keys WHERE team_id = $1 AND project_id = $2',
      [teamId, projectId],
    );
    expect(key.rows).toHaveLength(1);
    expect(key.rows[0].actor_id).toBe(body.admin.id);
    expect(key.rows[0].project_id).toBe(projectId);
    expect(await verifyRawKeyAgainstStoredHashAsync(body.apiKey, key.rows[0].key_hash)).toBe(true);

    const unclaimedProject = await pool.query(
      'SELECT count(*)::int AS count FROM project_members WHERE project_id = $1 AND user_id = $2',
      [siblingProjectId, body.admin.id],
    );
    expect(unclaimedProject.rows[0].count).toBe(0);

    const state = await pool.query(
      'SELECT admin_user_id, team_id, project_id, completed_at FROM enterprise_bootstrap_state WHERE singleton = TRUE',
    );
    expect(state.rows[0]).toMatchObject({ admin_user_id: body.admin.id, team_id: teamId, project_id: projectId });
    expect(state.rows[0].completed_at).not.toBeNull();

    const audit = await pool.query(
      "SELECT action FROM audit_log WHERE action = 'enterprise.claim' AND team_id = $1",
      [teamId],
    );
    expect(audit.rows).toHaveLength(1);

    const authorized = await fetch(`http://127.0.0.1:${port}/v1/changes`, {
      headers: { Authorization: `Bearer ${body.apiKey}` },
    });
    expect(authorized.status).toBe(200);

    // The bootstrap administrator can explicitly claim further legacy
    // projects/teams. Each claim gets its own project-bound key.
    const claimAdditional = (targetTeamId: string, targetProjectId: string) => fetch(
      `http://127.0.0.1:${port}/v1/enterprise/teams/${targetTeamId}/projects/${targetProjectId}/claim`,
      { method: 'POST', headers: { Authorization: `Bearer ${body.apiKey}` } },
    );
    const siblingClaim = await claimAdditional(teamId, siblingProjectId);
    expect(siblingClaim.status).toBe(201);
    const siblingBody = await siblingClaim.json() as { apiKey: string };
    expect((await fetch(`http://127.0.0.1:${port}/v1/changes`, {
      headers: { Authorization: `Bearer ${siblingBody.apiKey}` },
    })).status).toBe(200);

    const secondTeamId = crypto.randomUUID();
    const secondProjectId = crypto.randomUUID();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [secondTeamId, 'Existing Product']);
    await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3)', [
      secondProjectId, secondTeamId, 'Existing Product Memory',
    ]);
    const secondTeamClaim = await claimAdditional(secondTeamId, secondProjectId);
    expect(secondTeamClaim.status).toBe(201);
    const secondTeamBody = await secondTeamClaim.json() as { apiKey: string };
    expect((await fetch(`http://127.0.0.1:${port}/v1/teams/${secondTeamId}/members`, {
      headers: { Authorization: `Bearer ${secondTeamBody.apiKey}` },
    })).status).toBe(200);

    // The primary project's key cannot be widened by choosing another team
    // or project in the URL, even though its actor is a global administrator.
    expect((await fetch(`http://127.0.0.1:${port}/v1/teams/${secondTeamId}/members`, {
      headers: { Authorization: `Bearer ${body.apiKey}` },
    })).status).toBe(404);
    expect((await claimAdditional(teamId, secondProjectId)).status).toBe(404);
    const secondProjectMembership = await pool.query(
      'SELECT count(*)::int AS count FROM project_members WHERE project_id = $1 AND user_id = $2',
      [secondProjectId, body.admin.id],
    );
    expect(secondProjectMembership.rows[0].count).toBe(1);

    const adminMemberships = await pool.query(
      `SELECT team_id, project_id FROM project_members
       WHERE user_id = $1 ORDER BY team_id, project_id`,
      [body.admin.id],
    );
    const membershipKeys = adminMemberships.rows.map(row => row.team_id + ':' + row.project_id).sort();
    const expectedMembershipKeys = [
      teamId + ':' + projectId,
      teamId + ':' + siblingProjectId,
      secondTeamId + ':' + secondProjectId,
    ].sort();
    expect(membershipKeys).toEqual(expectedMembershipKeys);

    expect((await claimExisting('test-only-enterprise-bootstrap-token-32chars', teamId, projectId)).status).toBe(409);
  });

  it('rejects claiming a project that does not belong to the selected team without partial writes', async () => {
    const teamAId = crypto.randomUUID();
    const teamBId = crypto.randomUUID();
    const projectBId = crypto.randomUUID();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2), ($3, $4)', [
      teamAId, 'Team A', teamBId, 'Team B',
    ]);
    await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3)', [
      projectBId, teamBId, 'Project B',
    ]);

    const response = await claimExisting('test-only-enterprise-bootstrap-token-32chars', teamAId, projectBId);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'PROJECT_NOT_FOUND' });
    expect((await pool.query('SELECT count(*)::int AS count FROM enterprise_users')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT completed_at FROM enterprise_bootstrap_state WHERE singleton = TRUE')).rows[0].completed_at).toBeNull();
  });

  it('allows only one concurrent claim of an existing team', async () => {
    const teamId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, 'Claim Race']);
    await pool.query('INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3)', [
      projectId, teamId, 'Claim Race Project',
    ]);

    const responses = await Promise.all([
      claimExisting('test-only-enterprise-bootstrap-token-32chars', teamId, projectId),
      claimExisting('test-only-enterprise-bootstrap-token-32chars', teamId, projectId),
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    const counts = await pool.query(`SELECT
      (SELECT count(*)::int FROM enterprise_users) AS users,
      (SELECT count(*)::int FROM team_members WHERE team_id = $1 AND role = 'owner') AS owners,
      (SELECT count(*)::int FROM project_members WHERE project_id = $2 AND role = 'owner') AS project_owners,
      (SELECT count(*)::int FROM api_keys WHERE team_id = $1 AND project_id = $2) AS keys`, [teamId, projectId]);
    expect(counts.rows[0]).toEqual({ users: 1, owners: 1, project_owners: 1, keys: 1 });
  });

  it('rejects missing or incorrect out-of-band bootstrap token', async () => {
    expect((await provision('')).status).toBe(403);
    expect((await provision('incorrect-token')).status).toBe(403);
    expect((await pool.query('SELECT count(*)::int AS count FROM enterprise_users')).rows[0].count).toBe(0);
    await pool.query('DELETE FROM enterprise_bootstrap_state WHERE singleton = TRUE');
    expect((await provision('test-only-enterprise-bootstrap-token-32chars')).status).toBe(503);
    expect((await pool.query('SELECT count(*)::int AS count FROM teams')).rows[0].count).toBe(0);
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
  it('lets only the bootstrap administrator suspend users and permanently revokes their keys', async () => {
    const boot = await provision('test-only-enterprise-bootstrap-token-32chars');
    expect(boot.status).toBe(201);
    const owner = await boot.json() as {
      admin: { id: string };
      team: { id: string };
      project: { id: string };
      apiKey: string;
    };

    const addMember = await fetch(`http://127.0.0.1:${port}/v1/teams/${owner.team.id}/members`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'member@example.test',
        displayName: 'Team Member',
        projectId: owner.project.id,
        role: 'member',
      }),
    });
    expect(addMember.status).toBe(201);
    const member = await addMember.json() as { member: { id: string }; apiKey: string };

    const suspend = (status: 'active' | 'suspended', key = owner.apiKey, targetUserId = member.member.id) => fetch(
      `http://127.0.0.1:${port}/v1/enterprise/users/${targetUserId}/status`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      },
    );

    expect((await suspend('suspended', member.apiKey)).status).toBe(403);
    expect((await suspend('suspended', owner.apiKey, owner.admin.id)).status).toBe(400);

    const suspended = await suspend('suspended');
    expect(suspended.status).toBe(200);
    expect(await suspended.json()).toMatchObject({ userId: member.member.id, status: 'suspended', credentialsRevoked: true });
    const keyAfterSuspend = await pool.query(
      'SELECT revoked_at FROM api_keys WHERE actor_id = $1',
      [member.member.id],
    );
    expect(keyAfterSuspend.rows.length).toBeGreaterThan(0);
    expect(keyAfterSuspend.rows.every(row => row.revoked_at !== null)).toBe(true);
    const suspensionAudit = await pool.query(
      "SELECT actor_id, api_key_id FROM audit_log WHERE action = 'enterprise.user.suspend' AND resource_id = $1",
      [member.member.id],
    );
    expect(suspensionAudit.rows).toHaveLength(1);
    expect(suspensionAudit.rows[0].actor_id).toBe(owner.admin.id);
    expect(suspensionAudit.rows[0].api_key_id).not.toBeNull();

    const reactivated = await suspend('active');
    expect(reactivated.status).toBe(200);
    expect(await reactivated.json()).toMatchObject({ userId: member.member.id, status: 'active', reactivationRequiresNewKey: true });
    const keyAfterReactivate = await pool.query(
      'SELECT revoked_at FROM api_keys WHERE actor_id = $1',
      [member.member.id],
    );
    expect(keyAfterReactivate.rows.every(row => row.revoked_at !== null)).toBe(true);

    const memberRequest = await fetch(`http://127.0.0.1:${port}/v1/changes`, {
      headers: { Authorization: `Bearer ${member.apiKey}` },
    });
    expect(memberRequest.status).toBe(403);

    const rotated = await fetch(
      `http://127.0.0.1:${port}/v1/projects/${owner.project.id}/members/${member.member.id}/keys/rotate`,
      { method: 'POST', headers: { Authorization: `Bearer ${owner.apiKey}` } },
    );
    expect(rotated.status).toBe(200);
    const replacement = await rotated.json() as { apiKey: string };
    const newKey = await pool.query(
      'SELECT revoked_at FROM api_keys WHERE actor_id = $1 AND project_id = $2 ORDER BY created_at DESC LIMIT 1',
      [member.member.id, owner.project.id],
    );
    expect(newKey.rows[0]?.revoked_at).toBeNull();
    const authorizedAgain = await fetch(`http://127.0.0.1:${port}/v1/changes`, {
      headers: { Authorization: `Bearer ${replacement.apiKey}` },
    });
    expect(authorizedAgain.status).toBe(200);
  });

  it('lets the bootstrap administrator provision additional teams atomically', async () => {
    const boot = await provision('test-only-enterprise-bootstrap-token-32chars');
    expect(boot.status).toBe(201);
    const owner = await boot.json() as { admin: { id: string }; apiKey: string };

    const response = await fetch(`http://127.0.0.1:${port}/v1/teams`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Product', projectName: 'Product Memory' }),
    });
    expect(response.status).toBe(201);
    const body = await response.json() as {
      team: { id: string; name: string };
      project: { id: string; teamId: string; name: string };
      apiKey: string;
    };
    expect(body.team.name).toBe('Product');
    expect(body.project.teamId).toBe(body.team.id);

    const memberships = await pool.query(
      `SELECT tm.role AS team_role, pm.role AS project_role
       FROM team_members tm
       JOIN project_members pm ON pm.user_id = tm.user_id
       WHERE tm.team_id = $1 AND tm.user_id = $2 AND pm.project_id = $3`,
      [body.team.id, owner.admin.id, body.project.id],
    );
    expect(memberships.rows).toEqual([{ team_role: 'owner', project_role: 'owner' }]);

    const key = await pool.query('SELECT key_hash, actor_id FROM api_keys WHERE team_id = $1 AND project_id = $2', [
      body.team.id, body.project.id,
    ]);
    expect(key.rows[0].actor_id).toBe(owner.admin.id);
    expect(await verifyRawKeyAgainstStoredHashAsync(body.apiKey, key.rows[0].key_hash)).toBe(true);
  });

  it('requires ownership transfer before suspending a sole team owner', async () => {
    const boot = await provision('test-only-enterprise-bootstrap-token-32chars');
    const owner = await boot.json() as {
      admin: { id: string };
      team: { id: string };
      project: { id: string };
      apiKey: string;
    };
    const addMember = await fetch(`http://127.0.0.1:${port}/v1/teams/${owner.team.id}/members`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'future-owner@example.test',
        displayName: 'Future Owner',
        projectId: owner.project.id,
        role: 'member',
      }),
    });
    expect(addMember.status).toBe(201);
    const member = await addMember.json() as { member: { id: string } };

    const transfer = await fetch(`http://127.0.0.1:${port}/v1/teams/${owner.team.id}/transfer-ownership`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUserId: member.member.id, projectId: owner.project.id }),
    });
    expect(transfer.status).toBe(200);

    const suspend = await fetch(`http://127.0.0.1:${port}/v1/enterprise/users/${member.member.id}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${owner.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'suspended' }),
    });
    expect(suspend.status).toBe(409);
    expect(await suspend.json()).toMatchObject({ error: 'USER_IS_SOLE_TEAM_OWNER' });
    const status = await pool.query('SELECT status FROM enterprise_users WHERE id = $1', [member.member.id]);
    expect(status.rows[0].status).toBe('active');
  });

  it('rotates a project member key atomically and preserves viewer read-only scope', async () => {
    const boot = await provision('test-only-enterprise-bootstrap-token-32chars');
    const owner = await boot.json() as { team: { id: string }; project: { id: string }; apiKey: string };
    const addMember = await fetch(`http://127.0.0.1:${port}/v1/teams/${owner.team.id}/members`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${owner.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'viewer-rotation@example.test',
        displayName: 'Viewer Rotation',
        projectId: owner.project.id,
        role: 'viewer',
      }),
    });
    expect(addMember.status).toBe(201);
    const member = await addMember.json() as { member: { id: string }; apiKey: string };

    const rotate = await fetch(
      `http://127.0.0.1:${port}/v1/projects/${owner.project.id}/members/${member.member.id}/keys/rotate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.apiKey}` },
      },
    );
    expect(rotate.status).toBe(200);
    const rotated = await rotate.json() as { apiKey: string; scopes: string[] };
    expect(rotated.scopes).toEqual(['memories:read']);

    const keyRows = await pool.query(
      'SELECT key_hash, scopes, revoked_at FROM api_keys WHERE actor_id = $1 AND team_id = $2 AND project_id = $3 ORDER BY created_at',
      [member.member.id, owner.team.id, owner.project.id],
    );
    expect(keyRows.rows).toHaveLength(2);
    expect(keyRows.rows[0].revoked_at).not.toBeNull();
    expect(keyRows.rows[1].revoked_at).toBeNull();
    expect(keyRows.rows[1].scopes).toEqual(['memories:read']);
    expect(await verifyRawKeyAgainstStoredHashAsync(rotated.apiKey, keyRows.rows[1].key_hash)).toBe(true);

    const oldKeyRead = await fetch(`http://127.0.0.1:${port}/v1/changes`, {
      headers: { Authorization: `Bearer ${member.apiKey}` },
    });
    expect(oldKeyRead.status).toBe(403);
    const newKeyRead = await fetch(`http://127.0.0.1:${port}/v1/changes`, {
      headers: { Authorization: `Bearer ${rotated.apiKey}` },
    });
    expect(newKeyRead.status).toBe(200);
    const newKeyWrite = await fetch(`http://127.0.0.1:${port}/v1/events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotated.apiKey}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(newKeyWrite.status).toBe(403);
  });

});
