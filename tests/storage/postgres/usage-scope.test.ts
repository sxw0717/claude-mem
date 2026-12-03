// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import pg from 'pg';
import { PostgresUsageRepository } from '../../../src/storage/postgres/usage.js';
import { bootstrapServerPostgresSchema } from '../../../src/storage/postgres/schema.js';
import { createIsolatedSchema, dropSchema, poolForSchema } from '../../sdk/pg-isolation.js';

const databaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe.skipIf(!databaseUrl)('Postgres usage summary scope', () => {
  let pool: pg.Pool;
  let schema: string;
  let teamId: string;
  let projectAId: string;
  let projectBId: string;

  beforeEach(async () => {
    schema = await createIsolatedSchema(databaseUrl!, 'cm_usage_scope');
    pool = poolForSchema(databaseUrl!, schema);
    await bootstrapServerPostgresSchema(pool, 'off');

    teamId = crypto.randomUUID();
    projectAId = crypto.randomUUID();
    projectBId = crypto.randomUUID();
    await pool.query('INSERT INTO teams (id, name) VALUES ($1, $2)', [teamId, 'Usage Team']);
    await pool.query(
      'INSERT INTO projects (id, team_id, name) VALUES ($1, $2, $3), ($4, $2, $5)',
      [projectAId, teamId, 'Project A', projectBId, 'Project B'],
    );

    const usage = new PostgresUsageRepository(pool);
    await usage.record({ teamId, projectId: projectAId, kind: 'request', quantity: 3 });
    await usage.record({ teamId, projectId: projectBId, kind: 'request', quantity: 5 });
    await usage.record({ teamId, kind: 'tokens_in', quantity: 7 });
  });

  afterEach(async () => {
    if (pool) await pool.end();
    if (schema) await dropSchema(databaseUrl!, schema);
  });

  it('returns only the bound project usage for project-scoped keys', async () => {
    const summary = await new PostgresUsageRepository(pool).summarize({
      teamId,
      projectId: projectAId,
      since: new Date(Date.now() - 60_000),
    });
    expect(summary).toEqual({ request: 3 });
  });

  it('retains team-wide totals for team-scoped service keys', async () => {
    const summary = await new PostgresUsageRepository(pool).summarize({
      teamId,
      since: new Date(Date.now() - 60_000),
    });
    expect(summary).toEqual({ request: 8, tokens_in: 7 });
  });
});
