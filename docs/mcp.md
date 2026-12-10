# Serving Backscroll over MCP

`backscroll serve` exposes five read-only tools using the stateless MCP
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
- Any authorized client can query the configured index, including its historical
  content and indexed paths. Do not expose it to unrelated users or allow
  untrusted processes to access an unauthenticated local listener. The tools
  have no resource-reading API: `source_path` is a SQLite selector, never a
  filesystem read requested by a client.

## Wire contract

Discovery is optional for clients: `server/discover` returns `supportedVersions`,
server identity in `_meta`, and the tools capability. It does not initialize a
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
supported. Successful results have `resultType: "complete"`.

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
| `backscroll_search` | Ranked search, with CLI minimal-result fields, filters, opt-in `relax`, and optional `max_tokens` for the result array. Reports `count`, `omitted`, and retrieval provenance where applicable. |
| `backscroll_context` | Exact neighborhood by `uuid` or `source_path` plus `ordinal`; preserves CLI window and budget semantics. |
| `backscroll_list` | Indexed sessions with `recent` or order/pagination. |
| `backscroll_patterns` | Commands, failures, templates, sequences, and corrections. `after` (inclusive) and `before` (exclusive) filter every kind before aggregation or mining, just as in the CLI. |
| `backscroll_status` | Database path, index health, counts, and last indexed timestamp. |

Search, list, and patterns require `project` or `all_projects: true`; the server
never guesses a client's project from its own working directory. Tools return
`structuredContent` plus a text representation. Tool argument and execution
errors use `isError: true`. `tools/list` documents the accepted arguments.

Starting the listener and listing tools do not open the database. Each valid
tool call runs the [canonical startup coordinator](adr/0003-coordinar-sync-entre-procesos.md)
as a snapshot-read invocation, then queries SQLite through the shared query
service. The owner prepares and syncs the configured inputs, releases the lease,
and returns `snapshot_read: false` and `sync_status: "completed"`. When another
request or process already holds the lock, a follower looks at committed WAL
state and returns `snapshot_read: true` and `sync_status: "sync_in_progress"`.
If the snapshot is not ready, the tool reports a retryable `sync_in_progress`
error. Disconnecting an HTTP request cancels its startup and query work; it
never starts a background sync job. The perennial index survives server restarts.

The transport implementation is stdlib-only. The Go SDK v1.9.1 supports modern
stateless discovery and header mirroring, but its HTTP version check can reject
an unsupported header before comparing it to the body. Backscroll validates
both sides first so a mismatching header always gets `-32020`, even when one of
the versions is unsupported. This also lets the stdio and HTTP transports share
a strict, duplicate-member-aware parser without a legacy session layer.
