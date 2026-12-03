// SPDX-License-Identifier: Apache-2.0

import type { PostgresQueryable, JsonObject } from './utils.js';
import { newId, queryOne, toEpoch, toJsonObject } from './utils.js';

export type PostgresTeamRole = 'owner' | 'admin' | 'member' | 'viewer';

const TEAM_ROLES = new Set<PostgresTeamRole>(['owner', 'admin', 'member', 'viewer']);

/** Capabilities are intentionally conservative: viewers cannot write and members cannot administer membership. */
export function canManagePostgresTeam(role: PostgresTeamRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function canWritePostgresTeam(role: PostgresTeamRole): boolean {
  return role !== 'viewer';
}

export function isPostgresTeamRole(value: unknown): value is PostgresTeamRole {
  return typeof value === 'string' && TEAM_ROLES.has(value as PostgresTeamRole);
}

export interface PostgresTeam {
  id: string;
  name: string;
  metadata: JsonObject;
  createdAtEpoch: number;
  updatedAtEpoch: number;
}

export interface PostgresTeamMember {
  teamId: string;
  userId: string;
  role: PostgresTeamRole;
  metadata: JsonObject;
  createdAtEpoch: number;
  updatedAtEpoch: number;
}

interface TeamRow {
  id: string;
  name: string;
  metadata: unknown;
  created_at: Date;
  updated_at: Date;
}

interface TeamMemberRow {
  team_id: string;
  user_id: string;
  role: PostgresTeamRole;
  metadata: unknown;
  created_at: Date;
  updated_at: Date;
}

export class PostgresTeamsRepository {
  constructor(private client: PostgresQueryable) {}

  async create(input: { id?: string; name: string; metadata?: JsonObject }): Promise<PostgresTeam> {
    const id = input.id ?? newId();
    const row = await queryOne<TeamRow>(
      this.client,
      `
        INSERT INTO teams (id, name, metadata)
        VALUES ($1, $2, $3::jsonb)
        RETURNING *
      `,
      [id, input.name, JSON.stringify(input.metadata ?? {})]
    );
    return mapTeamRow(row!);
  }

  async addMember(input: {
    teamId: string;
    userId: string;
    role: PostgresTeamRole;
    metadata?: JsonObject;
  }): Promise<PostgresTeamMember> {
    if (!input.teamId.trim() || !input.userId.trim()) {
      throw new Error('teamId and userId are required');
    }
    if (!isPostgresTeamRole(input.role)) {
      throw new Error('Invalid team role');
    }
    const row = await queryOne<TeamMemberRow>(
      this.client,
      `
        INSERT INTO team_members (team_id, user_id, role, metadata)
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (team_id, user_id) DO UPDATE SET
          -- Owner promotion/transfer has a dedicated transaction. A generic
          -- add/upsert may update non-owner roles but must never demote an owner
          -- or silently promote another member to owner.
          role = CASE
            WHEN team_members.role = 'owner' OR excluded.role = 'owner' THEN team_members.role
            ELSE excluded.role
          END,
          metadata = excluded.metadata,
          updated_at = now()
        RETURNING *
      `,
      [input.teamId, input.userId, input.role, JSON.stringify(input.metadata ?? {})]
    );
    return mapTeamMemberRow(row!);
  }

  async getMember(teamId: string, userId: string): Promise<PostgresTeamMember | null> {
    const row = await queryOne<TeamMemberRow>(
      this.client,
      'SELECT * FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId],
    );
    return row ? mapTeamMemberRow(row) : null;
  }

  async listMembers(teamId: string): Promise<PostgresTeamMember[]> {
    const result = await this.client.query<TeamMemberRow>(
      'SELECT * FROM team_members WHERE team_id = $1 ORDER BY created_at ASC, user_id ASC',
      [teamId],
    );
    return result.rows.map(mapTeamMemberRow);
  }

  /**
   * Change a non-owner member's role. Ownership transfer is deliberately a
   * separate operation so an ordinary role update cannot accidentally leave
   * a team without an owner.
   */
  async updateMemberRole(input: {
    teamId: string;
    userId: string;
    role: PostgresTeamRole;
  }): Promise<PostgresTeamMember | null> {
    if (!isPostgresTeamRole(input.role) || input.role === 'owner') {
      throw new Error('Ownership changes require the dedicated ownership-transfer flow');
    }
    const row = await queryOne<TeamMemberRow>(
      this.client,
      `
        UPDATE team_members
        SET role = $3, updated_at = now()
        WHERE team_id = $1 AND user_id = $2 AND role <> 'owner'
        RETURNING *
      `,
      [input.teamId, input.userId, input.role],
    );
    return row ? mapTeamMemberRow(row) : null;
  }

  /**
   * Remove a non-owner member. The last/any owner cannot be removed through
   * this primitive; a future ownership-transfer operation must run first.
   */
  async removeMember(teamId: string, userId: string): Promise<boolean> {
    const result = await this.client.query(
      `DELETE FROM team_members WHERE team_id = $1 AND user_id = $2 AND role <> 'owner'`,
      [teamId, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getByIdForUser(input: {
    id: string;
    userId: string;
  }): Promise<PostgresTeam | null> {
    const row = await queryOne<TeamRow>(
      this.client,
      `
        SELECT teams.*
        FROM teams
        INNER JOIN team_members ON team_members.team_id = teams.id
        WHERE teams.id = $1 AND team_members.user_id = $2
      `,
      [input.id, input.userId]
    );
    return row ? mapTeamRow(row) : null;
  }
}

function mapTeamRow(row: TeamRow): PostgresTeam {
  return {
    id: row.id,
    name: row.name,
    metadata: toJsonObject(row.metadata),
    createdAtEpoch: toEpoch(row.created_at),
    updatedAtEpoch: toEpoch(row.updated_at)
  };
}

function mapTeamMemberRow(row: TeamMemberRow): PostgresTeamMember {
  return {
    teamId: row.team_id,
    userId: row.user_id,
    role: row.role,
    metadata: toJsonObject(row.metadata),
    createdAtEpoch: toEpoch(row.created_at),
    updatedAtEpoch: toEpoch(row.updated_at)
  };
}
