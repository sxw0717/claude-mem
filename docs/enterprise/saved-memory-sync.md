# Saved-memory sync — Phase 1

Status: server and local Worker integration implemented for saved observations. The protocol is separate from the existing CMEM Pro SyncHub protocol.

## Safety invariants

1. Only finalized, already-persisted observations enter this sync path.
2. Sync never calls POST /v1/events, enqueues generation jobs, retries observer inputs, or invokes a model.
3. Local capture remains available offline. Remote failures leave the local record and outbox intact.
4. Stable opaque IDs make retries idempotent.
5. The server never silently overwrites an existing shared record. Conflicts remain visible and blocked for explicit resolution.
6. The server's cursor feed is authoritative. SSE is only a wake-up; clients always recover by pulling from their last durably applied cursor.
7. The authenticated project key determines the remote project scope. Request bodies cannot widen team or project access.

## Server endpoints

### Push saved observations

POST /v1/projects/:projectId/memories/sync

Required scope: memories:write.

- Accepts at most 100 records per request.
- The team is derived from the verified key; the body cannot select a team.
- Stable record IDs are idempotency keys.
- Results are created, unchanged, or conflict.
- Conflicts never overwrite canonical content.
- The route does not queue inference or generation work; inferenceQueued is false.
- Newly imported records are embedded best-effort for semantic recall.

### Pull saved-memory changes

GET /v1/changes?after=0&limit=100

Required scope: memories:read.

- The cursor is an opaque decimal sequence; persist nextCursor only after applying the complete page.
- Team/project filters are derived from the verified API key.
- Each change contains an upsert/delete operation, stable observation ID, scope, snapshot or tombstone, and cursor.
- Continue while hasMore is true.

### Realtime wake-up

GET /v1/changes/stream?after=<last-applied-cursor>

Required scope: memories:read.

- ready confirms the stream is established; advance carries only a cursor hint; auth_revoked and reconnect direct the client to stop or reconnect.
- The stream revalidates key and membership status every 30 seconds and rotates connections after five minutes.
- Notifications contain no memory content. A missed event cannot lose data because clients recover through cursor pull.
- One Postgres LISTEN connection is multiplexed per HTTP server process.

## Local Worker configuration

Set all four environment variables before starting the Worker:

- CLAUDE_MEM_ENTERPRISE_SYNC_URL — enterprise server origin. HTTPS is required except for localhost development.
- CLAUDE_MEM_ENTERPRISE_SYNC_API_KEY — project-bound key with memories:read and memories:write.
- CLAUDE_MEM_ENTERPRISE_SYNC_PROJECT_ID — remote project bound to that key.
- CLAUDE_MEM_ENTERPRISE_SYNC_LOCAL_PROJECT — exact local project path allowed to sync.

One Worker configuration maps one local project to one remote enterprise project. The local path is an explicit allowlist; other projects in the same SQLite database are not uploaded. The key is read from the Worker process environment and is never returned by the status endpoint.

The Worker exposes GET /api/enterprise-sync/status with configuration state, cursor, pending/blocked counts, last success time, and last error. It never returns the API key.

## Local delivery behavior

- A separate SQLite outbox tracks local saved observations and tombstones. It does not reuse the CMEM Pro SyncHub outbox.
- Existing observations for the configured local project are backfilled on first enable.
- IDs are deterministic opaque hashes of the local device ID and local observation ID.
- The Worker pushes batches of up to 100 records, listens to the enterprise SSE stream, and retains a 15-second cursor-pull fallback.
- Imported records are marked with a non-null enterprise origin, indexed in local FTS and Chroma when enabled, and are not re-exported as native observations. The local project root and raw local metadata are not sent; absolute file references inside the project are converted to relative paths.
- Deleting an imported shared record creates a remote tombstone. Treat imported shared records as read-only; local edits are not published.
- Disabling the integration removes its SQLite triggers and stops local outbox collection. Re-enabling restores the triggers.

## Known v1 limits

- The client currently synchronizes observations, not session summaries, user prompts, or agent execution history.
- One local project maps to one remote project per Worker configuration.
- A changed local record with an already-used remote ID is blocked as remote_conflict. A versioned merge/review UI is not implemented.
- Feed retention/compaction and snapshot bootstrap for very large first-time clients are not enabled.
- SSO/OIDC, MFA, SCIM, invitation acceptance, and self-service credential recovery are separate identity work.

The lifecycle rule remains absolute: retrying sync means retrying delivery of a saved record, never retrying unfinished model inference.
