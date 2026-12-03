# Enterprise identity and RBAC — Phase 1

Status: initial API-key-backed enterprise identity and team/project authorization foundation. This is not SSO/OIDC.

## Implemented

- PostgreSQL `enterprise_users`, one-time bootstrap state, and `project_members` schema.
- `POST /v1/bootstrap`: secret-protected, one-time first-owner provisioning. It creates the first enterprise user, team, project, owner memberships, audit record, and a project-bound owner API key. The bootstrap state row is locked in the same transaction, so parallel bootstrap requests cannot both succeed.
- `CLAUDE_MEM_ENTERPRISE_RBAC=1`: strict API-key authentication requires an active enterprise user, team membership, and project membership for the verified key actor and scope. Local-dev bypass is disabled in this mode.
- `POST /v1/teams`: bootstrap enterprise administrator can create additional teams; the endpoint creates the first project, owner memberships, audit row, and project-bound owner key atomically.
- Viewer role is read-only even if a key still has write scope.
- Team member APIs: list, add, change role, remove. Adding a member requires a project ID and issues a project-bound API key shown once. A user already in the team can be added to another project.
- Project provisioning API: `POST /v1/teams/:teamId/projects`, which creates a project, records the creator's project membership, and returns a project-bound key.
- Atomic ownership transfer: `POST /v1/teams/:teamId/transfer-ownership` promotes an existing active team member, demotes the previous owner to admin, reconciles both users' project memberships, issues a new owner key for a selected project, and writes an audit event in one transaction.
- Project member APIs: `GET /v1/projects/:projectId/members`, `POST /v1/projects/:projectId/members`, `PATCH /v1/projects/:projectId/members/:userId`, and `DELETE /v1/projects/:projectId/members/:userId`, and `POST /v1/projects/:projectId/members/:userId/keys/rotate` support adding existing team users to a project, changing project roles, revoking access, and issuing a replacement project key.
- Member removal revokes that user's active keys for the team in the same transaction. Team role changes update team membership and key scopes without silently promoting project roles; effective write access requires non-viewer roles at both levels.
- Generic shared-actor read-only key delegation (`POST /v1/keys`) is disabled in strict enterprise RBAC mode to avoid issuing unnamed credentials attributed to the issuer.
- Membership, project creation, ownership transfer, bootstrap, and enterprise user status changes are audited.
- `PATCH /v1/enterprise/users/:userId/status` is restricted to the bootstrap enterprise administrator. Suspending a user revokes all of their active API keys transactionally; reactivation does not restore revoked keys. A sole team owner cannot be suspended until ownership is transferred, preventing teams from being stranded without an active owner.
- Team owner cannot be demoted or removed by ordinary member operations. Only the owner can grant the team-admin role.

## First deployment

1. Configure a cryptographically random bootstrap token of at least 32 characters as `CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN`. Keep it out of source control and logs.
2. Start the PostgreSQL server so schema bootstrap runs.
3. For a new, empty database, call the one-time endpoint:

```sh
curl -X POST "$CLAUDE_MEM_SERVER_URL/v1/bootstrap" \
  -H "Content-Type: application/json" \
  -H "X-Enterprise-Bootstrap-Token: $CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN" \
  -d '{
    "adminEmail": "admin@example.com",
    "adminName": "Enterprise Admin",
    "teamName": "Engineering",
    "projectName": "Shared Engineering"
  }'
```

4. Save the returned API key securely; it is returned only once. Remove `CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN` from the Compose `.env` file and restart the stack; normal operation does not need the bootstrap token.


### Existing populated team database

For a database that already contains teams/projects, do not call `/v1/bootstrap`. Use the one-time claim endpoint instead:

```sh
curl -X POST "$CLAUDE_MEM_SERVER_URL/v1/enterprise/claim" \
  -H "Content-Type: application/json" \
  -H "X-Enterprise-Bootstrap-Token: $CLAUDE_MEM_ENTERPRISE_BOOTSTRAP_TOKEN" \
  -d '{
    "adminEmail": "admin@example.com",
    "adminName": "Enterprise Admin",
    "teamId": "EXISTING_TEAM_ID",
    "projectId": "EXISTING_PROJECT_ID"
  }'
```

The claim operation requires the selected project to belong to the selected team. It creates one new enterprise administrator and owner membership for that team/project, records the claim in the audit log, marks the singleton bootstrap state complete, and returns a new project-bound key once. It refuses a completed bootstrap/claim or a database that already contains enterprise users. It does not automatically convert legacy team members or old API keys into verified people; they are rejected by strict RBAC until an administrator provisions each person and issues new project-bound credentials. Other existing projects remain inaccessible to the new owner until they are explicitly added as project memberships.

To bring additional legacy projects or teams into the same enterprise, use the first administrator's project-bound key to claim each one:

```sh
curl -X POST "$CLAUDE_MEM_SERVER_URL/v1/enterprise/teams/EXISTING_TEAM_ID/projects/EXISTING_PROJECT_ID/claim" \\
  -H "Authorization: Bearer $ENTERPRISE_ADMIN_API_KEY"
```

This endpoint is limited to the bootstrap enterprise administrator. It adds that administrator as owner of the selected team/project and returns a separate project-bound API key. Repeat it for each existing team/project that must be administered. It does not grant cross-project memory access to a single key; use each returned key only for its bound project.

5. After either bootstrap path and removal of the one-time token, enable `CLAUDE_MEM_ENTERPRISE_RBAC=1` on every server process and restart. In this mode, project-bound keys with active team and project membership are mandatory. Existing team-scoped service keys and keys whose `actor_id` is not an enterprise user will be rejected.
6. Use `POST /v1/teams` as the bootstrap enterprise administrator to create additional teams, each with an initial project and owner key.
7. Use `POST /v1/teams/:teamId/members` with `email`, `displayName`, `projectId`, and optional `role` to provision a member. Deliver the returned project-bound key to that person through a secure channel.

## Role policy

| Role | Read project memories | Write project memories | Manage team members/projects |
|---|---:|---:|---:|
| owner | yes | yes | yes |
| admin | yes | yes | yes |
| member | yes | yes | no |
| viewer | yes | no | no |

The effective write decision requires both team and project roles to be non-viewer. Team membership does not imply access to every project: the API key must be project-bound and the actor must also have a row in `project_members`.

## Identity limitations and next security work

- The current identity factor is possession of an individually issued API key. `adminEmail` and member email are administrator-provisioned labels; this API does not verify email ownership.
- SSO/OIDC, MFA, SCIM provisioning, invitation acceptance, password/session login for the PostgreSQL runtime, and recovery are not implemented. An administrator can rotate a member's key per project; self-service and enterprise-wide key rotation UX remain.
- Project creation currently issues a project-bound key to the creator. To grant another existing team member access to that project, call the team member add endpoint again with that project's ID; a separate key is returned.
- Team-level role changes do not overwrite project-level roles. Effective permissions are the intersection of team and project roles.
- Existing databases with teams use the one-time `/v1/enterprise/claim` flow. It deliberately refuses databases that already contain enterprise users; those require a separately reviewed identity migration.
- This does not create cross-enterprise multi-tenancy. One database/deployment is one enterprise boundary.

## Operational warning

Do not enable strict enterprise RBAC until the first owner has been bootstrapped and their project-bound API key has been stored. Keep the bootstrap token secret; after successful bootstrap, the database state permanently rejects a second bootstrap. Removing the environment token after bootstrap is recommended.

## Remaining before production sign-off

1. SSO/OIDC identity binding, MFA, SCIM provisioning, invitation acceptance, password/session login, and account recovery.
2. A reviewed claim/migration path for existing populated deployments; first-owner bootstrap intentionally refuses databases that already contain teams.
3. Project ownership transfer and project deletion/archival workflows.
4. Broader browser-based administration and self-service key rotation/recovery UX.
5. Backup/restore drills, feed retention/compaction, operational metrics, and deployment hardening.
6. Complete the full CI matrix and real offline/reconnect end-to-end validation before merging.

