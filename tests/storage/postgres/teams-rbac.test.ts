import { describe, expect, it } from 'bun:test';
import {
  canManagePostgresTeam,
  canWritePostgresTeam,
  isPostgresTeamRole,
} from '../../../src/storage/postgres/teams.js';

describe('Postgres team role policy', () => {
  it('allows only owners and admins to manage team membership', () => {
    expect(canManagePostgresTeam('owner')).toBe(true);
    expect(canManagePostgresTeam('admin')).toBe(true);
    expect(canManagePostgresTeam('member')).toBe(false);
    expect(canManagePostgresTeam('viewer')).toBe(false);
  });

  it('allows viewers to read but not write', () => {
    expect(canWritePostgresTeam('owner')).toBe(true);
    expect(canWritePostgresTeam('admin')).toBe(true);
    expect(canWritePostgresTeam('member')).toBe(true);
    expect(canWritePostgresTeam('viewer')).toBe(false);
  });

  it('accepts only the four supported team roles', () => {
    expect(isPostgresTeamRole('owner')).toBe(true);
    expect(isPostgresTeamRole('admin')).toBe(true);
    expect(isPostgresTeamRole('member')).toBe(true);
    expect(isPostgresTeamRole('viewer')).toBe(true);
    expect(isPostgresTeamRole('superadmin')).toBe(false);
    expect(isPostgresTeamRole(null)).toBe(false);
  });
});
