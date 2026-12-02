# Enterprise Shared Memory — Phase 1 implementation plan

Status: architecture baseline and implementation plan. Target: one enterprise deployment, multiple teams and projects, local-first clients.

## 1. Verified repository baseline

This fork already contains substantial server-side infrastructure. Phase 1 must extend it rather than introduce a second backend.

| Capability | Existing implementation | Phase 1 implication |
|---|---|---|
| Local memory | Worker + SQLite/FTS5; optional local vector index | Keep local capture and recall working offline |
| Remote persistence | PostgreSQL server runtime and schema bootstrap | Reuse the existing Postgres pool and repositories |
| Semantic retrieval | Postgres vector embeddings and keyword search | Reuse current embedding/search services |
| Agent ingestion | POST /v1/events and POST /v1/events/batch | Reuse validated, redacted, idempotent ingest |
| Identity | Postgres API keys with scopes, team and optional project | Keep API-key auth initially; add first-class user/member bootstrap |
| Access spaces | teams, team_members, projects | Treat teams/projects as initial authorization hierarchy |
| Audit | audit_log | Extend audit coverage for membership and sharing changes |
| Remote recall | Streamable HTTP MCP /v1/mcp, read-only | Preserve read-only recall keys; write requires separate scopes |
| Local cloud sync UI | /api/sync/status | Status probe only; not proof of bidirectional memory sync |
| Enterprise onboarding | Hosted-server docs say first-key/bootstrap UX is unfinished | Build secure bootstrap/invitation before employee rollout |

Relevant source locations: src/storage/postgres/schema.ts; src/storage/postgres/teams.ts; src/storage/postgres/projects.ts; src/storage/postgres/auth.ts; src/server/middleware/postgres-auth.ts; src/server/routes/v1/ServerV1PostgresRoutes.ts; src/services/worker/http/routes/CloudSyncRoutes.ts; src/server/runtime/create-server-service.ts; docs/public/hosted-server.mdx.

## 2. Product boundary

The first release targets one enterprise-controlled deployment. The deployment/database is the enterprise boundary; teams and projects are authorization scopes inside it. We must not claim cross-enterprise multi-tenancy until an explicit organization boundary and isolation tests exist.

Initial access model:
- Enterprise administrator: manages teams, membership, projects, API keys and retention.
- Team owner/admin: manages one team and its projects.
- Team member: reads/writes memories in authorized team/project scopes.
- Project-scoped agent key: can access only its bound project.
- Read-only agent key: may recall but cannot ingest, mutate, invite or administer.

No request-supplied teamId, projectId, organizationId or visibility value may widen the authenticated key's scope.

## 3. Critical lifecycle invariant

There are two different kinds of durable data:

1. Saved memory synchronization: delivery of already-persisted observations/memories between local and enterprise storage. This may use an outbox, stable IDs, idempotency keys, cursors and retries.
2. Inference work: live observer inputs that an AI provider has not yet processed. This is not a saved memory and must not be placed in a durable replay queue by the sync feature.

Phase 1 sync must only transfer already-saved records (and explicitly approved metadata). It must never replay failed observation-generation inputs, re-trigger provider calls, or create extra inference spend after an outage. Follow docs/architecture/observer-lifecycle.md and AGENTS.md.

## 4. Phase 1 target architecture

- Local Worker/SQLite remains the source of truth for an agent's local capture path.
- A dedicated sync adapter publishes only finalized, saved memory records to the enterprise server.
- The server authenticates the device/agent key and derives team/project scope from the verified key.
- PostgreSQL remains canonical for shared enterprise memories.
- A transactional server outbox records committed memory changes in the same transaction as the memory mutation.
- Clients pull changes with a monotonic cursor. SSE/WebSocket is only a wake-up signal; clients recover missed notifications by pulling from the last acknowledged cursor.
- Repeated deliveries are safe through stable record IDs and idempotency keys.
- Conflict handling is explicit: immutable source records plus versioned memory projections; no silent last-write-wins for human-edited shared knowledge.
- Remote MCP recall remains read-only by default. Write credentials use narrower, separate scopes.

## 5. Phase 1 work packages

### P1.1 — Contract and compatibility
- Document the memory record envelope and sync protocol.
- Preserve existing /v1/events ingestion semantics and local-only behavior.
- Define finalized record types that may sync and fields that are redacted/excluded.

### P1.2 — Identity and authorization (implemented, API-key-backed v1)
- Add a secure first-admin/bootstrap path and invitation/member lifecycle.
- Resolve API-key actor identity to an authenticated user where available.
- Enforce membership checks for team/project access, not only possession of a team-scoped API key.
- Add negative tests for cross-team and cross-project access.

### P1.3 — Saved-memory synchronization (implemented for observations)
- Add a local durable outbox for saved records only (not observer inputs).
- Add server-side transactional change feed/outbox and cursor-based pull.
- Add retry/backoff for delivery of saved records; preserve local data on remote failure.
- Add explicit deletion/tombstone propagation and audit events.

### P1.4 — Realtime and MCP (SSE server and local Worker listener implemented)
- Publish change notifications after transaction commit.
- Add SSE subscription with cursor replay through the durable feed.
- Add MCP tools for scoped shared-memory search/read; write tools remain separately authorized.

### P1.5 — Operations
- Extend Docker Compose and hosted-server documentation with secure bootstrap, backup/restore, key rotation and deployment health checks.
- Add metrics for sync lag, rejected authorization, retry backlog and event-feed lag.
- Add integration tests for offline recovery, duplicate delivery, revoked keys and permission changes.

## 6. Definition of done

- Existing local-only install and tests remain unchanged when enterprise sync is disabled.
- Two authorized users on the same team can share a finalized memory.
- A user on another team cannot read it unless an explicit enterprise-wide grant exists.
- A project-scoped key cannot read another project, even by changing request parameters.
- Offline clients resume saved-record synchronization from their last acknowledged cursor.
- SSE disconnect/reconnect cannot lose changes.
- Duplicate uploads do not duplicate memories or trigger duplicate inference.
- Sync outage cannot replay observer inputs or create delayed model spend.
- Audit records identify actor, key, scope, action and target.
- Relevant behavioral tests, root typecheck and production bundle build pass.

## 7. Implementation sequencing

The sequence above has been implemented in this branch using the existing PostgreSQL, Redis/BullMQ, MCP, and SQLite infrastructure. Do not add a second backend stack. The remaining work is production hardening and the explicitly listed v1 limitations below. The transactional change feed remains the source of truth; SSE is only a wake-up channel.


## 8. Implementation status (2026-12-02)

### P1.2 identity and authorization — initial API-key-backed foundation implemented

- Added PostgreSQL enterprise user, one-time bootstrap state, and project membership tables.
- Added secret-protected one-time `POST /v1/bootstrap` with transactional first-owner/team/project/key creation and audit.
- Added opt-in strict authorization via `CLAUDE_MEM_ENTERPRISE_RBAC=1`; it requires a project-bound key and active team + project membership for the verified key actor.
- Enforced viewer read-only behavior at authentication middleware.
- Added additional-team provisioning by the bootstrap administrator; team member list/add/role-change/removal routes; project creation and project member list/add/role-change/removal routes; atomic ownership transfer; enterprise user suspension/reactivation; and project-scoped key rotation.
- Member removal revokes the user's keys for the team; role changes update key scopes; mutations are audited.
- Added unit tests for role capabilities and middleware membership enforcement.

### P1.2 remaining before production sign-off

- This is API-key identity, not SSO/OIDC. Email values are admin-provisioned labels and are not verified.
- Invitation acceptance, MFA, SCIM, account recovery, and self-service key-management UX are not implemented. Administrator-driven project key rotation and enterprise-user suspension/reactivation exist; reactivation requires newly-issued credentials.
- Existing populated deployments need a reviewed claim/migration procedure; bootstrap intentionally refuses a database that already has teams.
- Team-level role changes do not overwrite project-level roles; effective permissions require both team and project grants.
- PostgreSQL integration tests cover bootstrap concurrency, strict team/project membership enforcement, user suspension/key revocation, SSE scope filtering, and saved-memory change-feed semantics. The dedicated enterprise CI workflow has passed on the current implementation; the full CI matrix is still running.
- Local Worker tests cover project-scoped outbox behavior, stable IDs, tombstones, and disabling the integration.

### Next package

P1.2 has an API-key-backed implementation and P1.3 now connects the local Worker to the enterprise project-scoped endpoints. Remaining production work is SSO/OIDC, conflict resolution, feed retention/snapshot bootstrap, summary synchronization, and operational hardening. Do not enqueue or replay observer inference inputs.


### P1.3 saved-memory sync — server and local Worker implemented for observations

- Added a durable `shared_memory_changes` feed populated by an observation-table trigger in the same transaction as saved-memory insert/update/delete.
- Added per-team transaction advisory locking around feed writes so sequence cursors cannot advance past a lower cursor that commits later.
- Added `GET /v1/changes` with project-derived filtering and resumable cursor pagination.
- Added `GET /v1/changes/stream` as a scoped SSE wake-up only; notifications contain cursor hints, are emitted post-commit, and long-lived streams revalidate keys/membership.
- Added `POST /v1/projects/:projectId/memories/sync` for batches of already-saved local memories, using stable IDs, idempotent retries, explicit no-overwrite conflicts, and best-effort embeddings.
- Added PostgreSQL integration tests for insert/update/delete, rollback consistency, scope moves, idempotent import, conflicts, and same-team cursor commit ordering.
- Added the local Worker adapter with a separate SQLite outbox, first-enable backfill, stable opaque IDs, project/server cursor binding, SSE reconnect, periodic cursor-pull fallback, tombstone propagation, local FTS/Chroma indexing, and local project-path redaction.

### P1.3 remaining

- The current client syncs saved observations. Session summaries, user prompts, and other durable memory classes are not yet included.
- Conflict review/resolution UI and version-aware overwrite are not implemented; conflicts are reported and never silently applied.
- Feed retention/compaction and snapshot bootstrap for large/new clients remain.
- Expand end-to-end offline/reconnect tests across multiple local projects and revoked credentials.
- Keep the enterprise outbox independent from the CMEM Pro SyncHub outbox; do not merge their acknowledgement semantics.
