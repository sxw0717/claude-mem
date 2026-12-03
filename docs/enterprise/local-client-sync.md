# Local Worker ↔ Enterprise memory sync

The local Worker can connect one local project to one enterprise Postgres project. It transfers only already-saved observations; it does not queue observer inputs, retry failed inference, or invoke a model.

## Configuration

Set these environment variables before starting the Worker:

- CLAUDE_MEM_ENTERPRISE_SYNC_URL — enterprise server origin, HTTPS required outside localhost.
- CLAUDE_MEM_ENTERPRISE_SYNC_API_KEY — a project-scoped API key with memories:read and memories:write.
- CLAUDE_MEM_ENTERPRISE_SYNC_PROJECT_ID — the remote project bound to that key.
- CLAUDE_MEM_ENTERPRISE_SYNC_LOCAL_PROJECT — exact local project path to share.

All four values are required. The local project path is a deliberate allowlist: other projects in the same SQLite database are not uploaded. The API key is read from the process environment and is never returned by the local status endpoint.

## Delivery behavior

- A separate SQLite outbox tracks local saved observations and tombstones. It does not reuse the CMEM Pro SyncHub outbox.
- IDs are deterministic opaque hashes of the local device ID and local observation ID. Retries are idempotent.
- The Worker pushes saved records in batches of at most 100 and pulls the server's durable cursor feed.
- SSE is only a wake-up signal. Every notification is recovered through cursor pull; a 15-second poll remains as a fallback.
- Imported records are marked with a non-null sync origin so they are not re-exported as native records. Deleting a shared imported record creates a remote tombstone.
- The server refuses silent overwrites. A changed local record that conflicts with an existing remote ID is held in the local outbox with remote_conflict for explicit resolution.
- Imported shared memories are indexed in local FTS and Chroma when enabled.

## Status

GET /api/enterprise-sync/status returns configuration state, cursor, pending/blocked counts, and the last sync result. It never includes the API key.

Changing the local project mapping after first initialization is rejected rather than silently merging two local projects into one remote scope. Disable the integration and explicitly migrate/reset its local sync state before changing the mapping.
