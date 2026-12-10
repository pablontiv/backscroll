# Serving Backscroll over MCP

`backscroll serve` exposes seven read-only query and diagnostic tools and four index maintenance tools using the stateless MCP
[`2026-07-28` revision](https://modelcontextprotocol.io/specification/2026-07-28/basic).
Start one server for a trusted client or shared set of agent tasks. Clients can
reuse it without sharing a conversation, handshake, or session ID. The CLI
remains available independently.

## Transports and trust boundary

- `backscroll serve` listens on `127.0.0.1:0` by default. The server prints
  the actual `http://IP:port/mcp` URL on **stderr**. Set `--listen 127.0.0.1:8765`
  or `--listen '[::1]:8765'` for a fixed port. `/mcp` accepts JSON POSTs; it does
  not open a standalone SSE stream, issue `Mcp-Session-Id`, or implement GET or
  DELETE. Ctrl-C or SIGTERM cancels active work and shuts the process down.
- `backscroll serve --stdio` takes newline-delimited JSON-RPC frames on stdin
  and writes only JSON-RPC frames to stdout. It processes calls in order, can
  cancel the active call via `notifications/cancelled`, and exits at EOF after
  processing queued requests. HTTP flags cannot be combined with `--stdio`.
- HTTP permits an absent `Origin` or a single `http://localhost`,
  `http://127.0.0.1`, or `http://[::1]` origin with an optional valid port.
  Other origins return 403, including for authenticated clients. Origin
  validation is not authentication.
- If `BACKSCROLL_MCP_TOKEN` is nonempty, every HTTP request to `/mcp` needs
  `Authorization: Bearer <token>`. `--token-env NAME` selects another required
  environment variable. Non-loopback binds require **both**
  `--allow-non-loopback` and a nonempty token. Direct HTTP does not encrypt
  traffic: use a trusted network and TLS termination for remote access.
- Only give **trusted, authorized clients** access to either transport. There
  is no per-tool authorization or read-only credential: every client that can
  call tools can query historical content, annotate it, rebuild the index, or
  replace the active database through recovery. In particular, other local
  processes can reach an unauthenticated loopback listener.
- Query `source_path` and annotation `path` are SQLite selectors, not file
  reads. Recovery is different: `from` names a **server filesystem path**
  (relative paths use the server's working directory). It is not an upload,
  URL, or client-local path, and is not confined to the input manifests or
  index directory. The server accesses it with its own OS permissions.
  Supply only a trusted Backscroll database and preview with `dry_run: true`
  before applying.

## Wire contract

Discovery is optional for clients: `server/discover` returns `supportedVersions`,
server identity in `_meta`, the tools capability, and `capabilities.extensions`
with `"io.modelcontextprotocol/tasks": {}`. It does not initialize a
session. Both discovery and `tools/list` return private client-cache TTL hints;
HTTP intermediaries receive `Cache-Control: no-store`. There are no runtime
catalog mutations or change notifications.

Each request includes `params._meta` with string
`io.modelcontextprotocol/protocolVersion` and object
`io.modelcontextprotocol/clientCapabilities` (use `{}` if no capabilities).
For HTTP, `Mcp-Protocol-Version` and `Mcp-Method` must match the body, and
`tools/call` requires `Mcp-Name` mirroring `params.name`. Missing or mismatched
headers yield HTTP 400 / JSON-RPC `-32020`, and an unsupported revision yields
`-32022` with `data.requested` and `data.supported`. Malformed metadata, such as
non-string or duplicate versions, yields `-32602`. These are the published
revision's names and codes, not those from earlier drafts. `initialize` is not
supported. Inline results have `resultType: "complete"`; a negotiated sync or rebuild
returns `resultType: "task"` and a handle.

```bash
# First run: backscroll serve --listen 127.0.0.1:8765
curl -sS http://127.0.0.1:8765/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/call' \
  -H 'Mcp-Name: backscroll_search' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
    "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},
    "name":"backscroll_search","arguments":{"query":"migration","all_projects":true}}}'
```

## Tools and freshness

| Tool | Purpose |
| --- | --- |
| `backscroll_search` | Ranked search with CLI `fields: "minimal"` (default) or `"full"`, filters, opt-in `relax`, and optional `max_tokens` for the selected projection of the result array. Reports `count`, `omitted`, and retrieval provenance where applicable. |
| `backscroll_context` | Exact neighborhood by `uuid` or `source_path` plus `ordinal`; preserves CLI window and budget semantics. |
| `backscroll_list` | Indexed sessions with `recent` or order/pagination. |
| `backscroll_patterns` | Commands, failures, templates, sequences, and corrections. `after` (inclusive) and `before` (exclusive) filter every kind before aggregation or mining, just as in the CLI. |
| `backscroll_status` | Database path, index health, counts, and last indexed timestamp. |
| `backscroll_config` | Effective database path, session directories, and active input manifest inventory, as in `config --json`. No arguments. |
| `backscroll_validate` | Prepared-index integrity checks, including FTS membership and routing, as in `validate --json`. No arguments. |
| `backscroll_sync` | Synchronize the configured inputs, either as a Tasks job or inline. Takes only the optional boolean `async_only`. |
| `backscroll_annotate` | Upsert `kind` and `label` on an existing indexed message. Use `uuid` or `path` plus nonnegative `ordinal` for legacy/exact coordinates. Any coordinates supplied with the UUID must agree. |
| `backscroll_rebuild` | Run startup sync, rebuild both FTS indexes, backfill derived data, and re-resolve projects as in the CLI. Accepts the optional boolean `async_only`. |
| `backscroll_recover` | Plan or apply a union of the active and stranded database. Requires `from`; optional boolean `dry_run` defaults to `false` (apply). Returns counts, active and backup paths, and whether the replacement was installed. |

Search, list, and patterns require `project` or `all_projects: true`; the server
never guesses a client's project from its own working directory. Inline tools
return `structuredContent` plus a text representation. Query validation and
tool execution errors use `isError: true`; invalid sync or rebuild arguments are JSON-RPC
`-32602`. A failed integrity check can carry the CLI validation report in
`structuredContent` even though `isError` is true. `tools/list` documents the
accepted arguments. If `backscroll_recover` with `dry_run: true` finds planning
conflicts or uninterpretable rows, the tool error text includes each diagnostic
code and summary, as in CLI stderr, without a partial `structuredContent` report.

Patterns supports `trend: true` only for commands and failures. It returns
weekly `trends` instead of flat `patterns`, with both overall and per-week
census counts for failures. For corrections, `pending: true` excludes annotated
candidates before pagination; a positive `batch` replaces a `limit` of 20
(the default). Sequences use `min_length` and `max_length` (default 2 and 6;
zero also selects the respective default). As in the CLI, `pending` and `batch`
have no effect outside corrections, and lengths have no effect outside
sequences, but numeric bounds are still validated before startup.

Starting the listener and listing tools do not open the database. Each valid
read-only tool runs the [canonical startup coordinator](adr/0003-coordinar-sync-entre-procesos.md).
An owner prepares and syncs the configured inputs, releases the lease, and
returns `snapshot_read: false` and `sync_status: "completed"`. Under contention:

- Query tools and `backscroll_validate` are snapshot reads. They inspect the
  committed WAL state and return `snapshot_read: true` with
  `sync_status: "sync_in_progress"`, or a retryable `sync_in_progress` error
  if the snapshot is not ready.
- `backscroll_config` is a metadata read. It returns preflight-validated
  configuration without opening the database, even if there is no committed
  snapshot yet. It reports `snapshot_read: false` and
  `sync_status: "sync_in_progress"`.

Annotation, sync, and rebuild use the CLI's mutation startup class. Recovery
uses remediation, which skips the ordinary compatible-open and startup sync
so a database that normal startup rejects can still be recovered. Both classes
wait up to 5 seconds for the canonical startup lease under contention and
return a retryable `isError: true` with `sync_in_progress` if still busy. The
lease remains held through the operation, including recovery's post-install
sync. Recovery previews do not install a replacement, create a backup, or
sync inputs, but still acquire the startup sidecar lock. If post-install
sync fails, the error includes a structured report with `installed: true`
and the backup path: the replacement was not rolled back.

Disconnecting an HTTP request cancels its inline work. Completed mutations
are not undone by disconnecting. The perennial index survives server restarts.
`serve`, `skill`, and `presets` remain host-local CLI bootstrap commands.

## Sync and rebuild tasks

Advertise the [Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview)
per request by setting `io.modelcontextprotocol/clientCapabilities` in `_meta`
to `{"extensions":{"io.modelcontextprotocol/tasks":{}}}`. Call `backscroll_sync`
or `backscroll_rebuild` with `{}` or `{"async_only":true}`. The response
includes `resultType: "task"`, `status: "working"`, an opaque `taskId`,
`pollIntervalMs: 2000`, and UTC `expiresAt`. Concurrent calls for the same
operation and database attach to its working task, including from different
server processes. A sync call does not attach to a rebuild, or vice versa.
The job retains the canonical startup lease from publication through
finalization; queries use the last committed WAL snapshot while it is held.

Poll with `tasks/get` and `params.taskId`, repeating the capability in `_meta`.
Over HTTP mirror the method in `Mcp-Method`; omit `Mcp-Name` for task methods.
A working task reports `phase` (`discovery`, `hashing`, `parsing`, or `commit`)
and `progress.files`, a checkpointed count for the current phase. Phases with
no work can be skipped, and fast phases may pass between polls. At `commit`,
the count is the size of the index batch. A completed task reports
`result: {"sync_status":"completed","files_indexed":N}`. Rebuild reports
its startup sync phases with a `rebuild_` prefix, then `rebuild_running`;
its completed result also includes `"rebuild_status":"completed"`. Failed
and cancelled tasks report an `error` object with `code` and `message` instead.

- A request disconnect does not cancel a published job. Any authorized client
  with the handle can poll or cancel on either transport. Terminal responses
  are immutable, and remain retrievable after restart against the same index.
  The server does not resume interrupted jobs: a working record left by a dead
  owner becomes `failed` (`sync_interrupted` or `rebuild_interrupted`) when a task operation can acquire
  the startup lease. Stdio EOF, like server shutdown, ends the worker lifetime.
- Send `tasks/cancel` with the same parameters to request cancellation. It may
  return `working` until the worker stops. A private filesystem signal lets a
  peer request cancellation even while SQLite has an active writer. The worker
  cancels the job context and lets the current transaction roll back; a
  transaction past its commit boundary may finish, and earlier commits are
  not undone. Cancelling a terminal task returns its unchanged state. When
  the latest retained task is a cancelled sync, MCP query tools use the snapshot with
  `sync_status: "sync_cancelled"` instead of implicitly retrying it. Use an
  explicit `backscroll_sync` to retry; this does not change CLI startup policy.
- V22 stores task records in `mcp_tasks`. Rebuild stores its job kind and
  rebuild stage in the progress JSON, leaving the V22 phase constraint and
  existing sync records unchanged. `--task-ttl` accepts a Go duration
  of at least `1ms` (default `1h`). Expiry is fixed at creation, not extended by
  polls; it also bounds worker lifetime. Expired handles immediately become
  unavailable. Expired records and cancellation markers are pruned lazily under
  the lease. Missing or expired handles yield `-32000` with
  `error.data.code: "task_not_found_or_expired"`. Task records are transient
  server state, not part of the perennial history union performed by `recover`.
- Without the capability, sync and rebuild run inline under the same lock
  with a 30s context deadline, and do not create a task. `async_only: true`
  and both task methods instead yield `-32000` with
  `error.data.code: "unsupported_capability"` without opening the database.

For black-box checks of atomicity, classify fixture rows relative to the
configured input root (or by exact known fixture paths). Matching `%/big/%`
against absolute paths also matches the baseline when the work directory has
an ancestor called `big`.

The transport implementation is stdlib-only. The Go SDK v1.9.1 supports modern
stateless discovery and header mirroring, but its HTTP version check can reject
an unsupported header before comparing it to the body. Backscroll validates
both sides first so a mismatching header always gets `-32020`, even when one of
the versions is unsupported. This also lets the stdio and HTTP transports share
a strict, duplicate-member-aware parser without a legacy session layer.
