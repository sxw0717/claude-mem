# Saved-memory sync contract — Phase 1

Status: server-side durable import and cursor-pull foundation. The repository already contains a mature local SQLite outbox and cursor-pull engine for its separate CMEM Pro SyncHub protocol; enterprise PostgreSQL is not yet connected to that client.

## Invariants

1. Only already-persisted observation/memory records may enter this sync path.
2. Sync does not call `POST /v1/events`, enqueue generation jobs, or replay observer inputs.
3. Every imported memory carries a stable source ID. Replaying the same record is idempotent.
4. Existing shared content is never overwritten implicitly. If a stable ID exists with different content or belongs to another scope, the import reports a conflict.
5. Every committed observation insert, relevant update, and delete emits a durable feed row in the same PostgreSQL transaction.
6. Sequence cursors are the source of truth. SSE/WebSocket may later wake clients, but reconnect recovery always uses cursor pull.
7. Project scope comes from the verified API key and is also checked against the requested project path. A request body cannot widen it.

## Endpoints

### Push finalized local memories

`POST /v1/projects/:projectId/memories/sync`

Required scope: `memories:write`.

Body:

```json
{
  "records": [
    {
      "id": "stable-local-memory-id",
      "kind": "fact",
      "content": "A finalized memory already saved locally",
      "metadata": { "source": "local-sqlite" },
      "createdAt": "2026-12-02T07:00:00.000Z"
    }
  ]
}
```

- Maximum 100 records per request.
- `teamId` is derived from the authenticated key; it is not accepted from the body.
- `id` is the idempotency key.
- Results are `created`, `unchanged`, or `conflict`.
- Conflicts do not overwrite the canonical row. A caller must retain the local copy and resolve it explicitly.
- The route does not enqueue inference or generation jobs. The response includes `inferenceQueued: false`.
- New imports are embedded best-effort for semantic recall; an embedding failure does not roll back the saved memory and can be recovered by the existing embedding backfill.

### Pull saved-memory changes

`GET /v1/changes?after=0&limit=100`

Required scope: `memories:read`.

- `after` is an opaque decimal sequence cursor; use the returned `nextCursor` unchanged on the next request.
- `limit` is 1–500 (default 100).
- The server derives team/project filters from the verified key. Project-bound keys never receive sibling-project changes.
- Each change has `operation: upsert | delete`, stable `observationId`, scope, snapshot/tombstone record, and cursor.
- Persist the new cursor only after the client has durably applied the complete page.
- If `hasMore` is true, continue pulling from `nextCursor` until caught up.

### Realtime wake-up stream

`GET /v1/changes/stream?after=<last-applied-cursor>`

Required scope: `memories:read`.

- Returns Server-Sent Events. `ready` confirms the stream is established; `advance` carries only a cursor wake-up; `auth_revoked` tells the client to stop; `reconnect` asks the client to reconnect.
- On `ready`, every `advance`, every reconnect, and periodically while connected, pull `GET /v1/changes` from the client's last durably applied cursor. The SSE payload is not the memory data source.
- The stream is scoped to the verified key's team and optional project. It revalidates key and membership status every 30 seconds.
- Connections are rotated after five minutes. Reconnect and resume from the local cursor; do not rely on the SSE `after` parameter for replay.
- The server multiplexes subscribers over one Postgres `LISTEN` connection per HTTP server process. If the listener is temporarily unavailable, the durable cursor feed remains correct; clients must continue periodic cursor pulls.


### Realtime wake-up stream

`GET /v1/changes/stream` opens a project/team-scoped Server-Sent Events stream.

- The PostgreSQL trigger emits `NOTIFY` only after the transaction commits.
- The event payload contains only a cursor hint and scope identifiers, never memory content.
- The initial `ready` event confirms the listener is attached; clients must immediately pull `GET /v1/changes` from the cursor they supplied. On every `advance`, pull again from the client's own last durably applied cursor.
- A malformed/lost notification cannot lose data; cursor pull remains authoritative.
- One shared PostgreSQL LISTEN connection is multiplexed to active SSE clients per server process. The stream sends keepalives, revalidates API-key/read scope and strict-mode membership every 30 seconds, and closes after five minutes so clients reconnect and re-authenticate.

## Database implementation

`shared_memory_changes` is populated by an `AFTER INSERT / UPDATE / DELETE` trigger on `observations`. The trigger is in the same transaction as the observation mutation. It watches project/team/kind/content/metadata changes, not embedding-only backfills. Moving a record between projects emits a tombstone for the old scope and an upsert for the new scope.

Tombstones intentionally have no foreign key to teams/projects so they survive cascade deletion of their source scope. Retention/compaction is not enabled yet; do not delete feed rows until a retention policy and minimum active-client cursor strategy exist.

## Not yet implemented

- The repository already has a mature local SQLite outbox/retry engine (`CloudSync`) and cursor-atomic pull/apply engine (`SyncClient` + `SyncApply`) for the existing CMEM Pro SyncHub protocol. They are not yet wired to this enterprise PostgreSQL protocol. The next step is to adapt/reuse those components rather than build a second generic flusher.
- Enterprise-specific project credential configuration and client-side mapping/apply logic.
- Version-aware conflict resolution/merge UI.
- Feed retention and snapshot bootstrap for a new client.
- The local client is not yet wired to this enterprise SSE stream; the stream endpoint is implemented, but client reconnect/pull integration remains.
- End-to-end offline/reconnect tests with real local SQLite and PostgreSQL.

This work must continue to preserve the observer lifecycle: a sync retry is a retry of a saved memory record, never a retry of an unfinished model inference.
