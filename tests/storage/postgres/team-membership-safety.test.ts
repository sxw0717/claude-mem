// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import pg from 'pg';
import { PostgresTeamsRepository } from '../../../src/storage/postgres/teams.js';
import { bootstrapServerPostgresSchema } from '../../../src/storage/postgres/schema.js';
import { createIsolatedSchema, dropSchema, poolForSchema } from '../../sdk/pg-isolation.js';

const databaseUrl = process.env.CLAUDE_MEM_TEST_POSTGRES_URL;

describe.skipIf(!databaseUrl)('Postgres team membership repository safety', () => {
  let pool: pg.Pool;
  let schema: string;

  beforeEach(async () => {
    schema = await createIsolatedSchema(databaseUrl!, 'cm_team_membership');
    pool = poolForSchema(databaseUrl!, schema);
    await bootstrapServerPostgresSchema(pool, 'off');
  });

  afterEach(async () => {
    if (pool) await pool.end();
    if (schema) await dropSchema(databaseUrl!, schema);
  });

  it('keeps addMember idempotent without demoting or promoting an owner', async () => {
    const teams = new PostgresTeamsRepository(pool);
    const team = await teams.create({ name: 'Membership safety' });

    const owner = await teams.addMember({
      teamId: team.id,
      userId: 'owner-user',
      role: 'owner',
    });
    expect(owner.role).toBe('owner');

    const attemptedOwnerDemotion = await teams.addMember({
      teamId: team.id,
      userId: 'owner-user',
      role: 'member',
    });
    expect(attemptedOwnerDemotion.role).toBe('owner');

    const member = await teams.addMember({
      teamId: team.id,
      userId: 'regular-user',
      role: 'member',
    });
    expect(member.role).toBe('member');

    const attemptedOwnerPromotion = await teams.addMember({
      teamId: team.id,
      userId: 'regular-user',
      role: 'owner',
    });
    expect(attemptedOwnerPromotion.role).toBe('member');

    const updatedMember = await teams.addMember({
      teamId: team.id,
      userId: 'regular-user',
      role: 'viewer',
    });
    expect(updatedMember.role).toBe('viewer');
  });

  it('does not allow ordinary role update or removal to change an owner', async () => {
    const teams = new PostgresTeamsRepository(pool);
    const team = await teams.create({ name: 'Owner protection' });
    await teams.addMember({ teamId: team.id, userId: 'owner-user', role: 'owner' });

    expect(await teams.updateMemberRole({
      teamId: team.id,
      userId: 'owner-user',
      role: 'member',
    })).toBeNull();
    expect(await teams.removeMember(team.id, 'owner-user')).toBe(false);
    expect((await teams.getMember(team.id, 'owner-user'))?.role).toBe('owner');
  });
});
