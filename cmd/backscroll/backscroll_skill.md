---
name: backscroll
description: "Use proactively before feature, bug, test, refactor, or decision work that may have prior history, and whenever earlier sessions, conversations, commands, errors, or decisions from Claude Code, Pi, OMP, OpenCode, Codex CLI, or Antigravity (agy) may matter. Spanish triggers include 'sesiones anteriores', 'lo que hablamos', 'qué decidimos', 'ya lo hicimos', 'qué hicimos con', 'qué error dio', 'dónde corrí', 'historial de sesiones', and 'busca en sesiones'."
user-invocable: true
---

# Backscroll Recipe — Recall-First for Agents

Backscroll is the primary local episodic index for coding-agent work and the source of indexed history. Run Backscroll before starting feature, bug, test, refactor, or decision work that may have history. A hit is evidence from indexed rows. An empty result is only query/index uncertainty: it does not prove the event, file, or decision never existed.

Ordinary snapshot-read, metadata-read, and mutation owners validate active manifests
and attempt one incremental sync before executing. Busy readers may follow the
last committed snapshot; remediation (`recover`) skips preparation/pre-sync and
syncs only after installing a replacement. See `docs/sync.md` for these exceptions.
Session, plan, and Markdown files are ingestion inputs; SQLite is the perennial
record used by search, context, list, patterns, status, and validate.
Use `search` for discovery. Search publishes exact context identity with every result. For one selected result, use its opaque UUID when non-null; only when UUID is null, use its exact stored source path plus ordinal. Then use `context` for the immediate positional neighborhood. Both surfaces are database-backed.

## 1) Choose the available path

Prefer Backscroll MCP tools when they are present in your toolset. Use the names exposed by your host (it may prefix the names below) and pass structured arguments, not shell flags. No local binary or CLI preflight is needed for MCP. If MCP is unavailable or the needed tool is missing, use the equivalent CLI command with `--robot` or `--json` where supported. Check availability with `command -v backscroll`; if neither path is available, report the gap and ask before installing the CLI (see `README.md`). A query error, empty result, or busy snapshot is not by itself a reason to switch indexes. Before switching, confirm the fallback targets the intended database and inputs; MCP uses the **server's** configuration and filesystem.

| MCP tool | CLI fallback | Purpose |
| --- | --- | --- |
| `backscroll_search` | `backscroll search "QUERY" --robot --fields minimal --max-tokens 2000` | Ranked discovery. |
| `backscroll_context` | `backscroll context --uuid "$UUID" --json --max-tokens 2000` | Exact indexed neighbors; selectors below. |
| `backscroll_list` | `backscroll list --json` | Session inventory. |
| `backscroll_patterns` | `backscroll patterns --kind commands --json` | Pattern census, not ranked retrieval. |
| `backscroll_status` | `backscroll status --json` | Index health and freshness. No MCP arguments. |
| `backscroll_config` | `backscroll config --json` | Effective database and active input manifests. No MCP arguments. |
| `backscroll_validate` | `backscroll validate --json` | Prepared-index integrity, not input inventory. No MCP arguments. |
| `backscroll_sync` | Normal CLI command startup | Explicit refresh in MCP; there is no standalone CLI sync command. A valid CLI command such as `backscroll status --json` attempts incremental sync as startup owner. |
| `backscroll_annotate` | `backscroll annotate --uuid "$UUID" --kind correction --label "$LABEL"` | Upsert a label by UUID or exact `path` + `ordinal`. |
| `backscroll_rebuild` | `backscroll rebuild` | Repair FTS and refresh derived data. Not a missing-input discovery tool. |
| `backscroll_recover` | `backscroll recover --from "$STRANDED_DB" --dry-run` | Operator-only remediation. Preview before applying; MCP `from` is server-local. |

`backscroll presets install`, `backscroll skill` (including install/restore), and `backscroll serve` are host-local CLI commands, not MCP tools. For explicit sync or rebuild, pass `{}` by default. If the client negotiates Tasks, `backscroll_sync` and `backscroll_rebuild` can return a handle; poll `tasks/get` until terminal before claiming completion. Without Tasks they run bounded inline; request `async_only: true` only with Tasks support. Check `snapshot_read` and `sync_status` on MCP reads: `sync_in_progress` may mean results are from the last committed snapshot. If a previous MCP sync was cancelled, an explicit `backscroll_sync` can retry it. See `docs/mcp.md` for task and freshness details.

## 2) When to Invoke (automatic triggers)

Invoke `/skill:backscroll` automatically for:

- Starting a feature: query the feature name and goal.
- Fixing a bug: query the exact error, symptom, or failing command.
- Writing tests: query the test subject and related module.
- Refactoring: query the module, interface, or previous pattern.
- Decision questions: query the decision topic and alternatives.
- Debugging execution: query command names, paths, flags, exit codes, and use search with `content_type: "tool"` (CLI `--content-type tool`).
- Questions about earlier sessions or conversations in any indexed agent (Claude Code, Pi, OMP, OpenCode, Codex CLI, Antigravity (agy)): query the topic, not the agent name. For example, “what did we decide in the Antigravity (agy) session about FTS?” → query the FTS decision.

Spanish trigger equivalents include "ya lo hicimos", "qué hicimos con", "qué error dio", "dónde corrí", "qué decidimos", "sesiones anteriores", "lo que hablamos", "historial de sesiones", and "busca en sesiones". Do not wait for explicit recall requests; missed lookup cost is rework and duplicate decisions.

## 3) Canonical input location

Input manifests are loaded only from:

```text
<config_dir>/backscroll/inputs/*.inputs.toml
```

where `<config_dir>` is non-empty `BACKSCROLL_CONFIG_DIR`, otherwise `$HOME/.config`
on every OS (Windows: `<user-home>\.config`). `XDG_CONFIG_HOME`, macOS Application
Support, and `%APPDATA%` do not select this directory. The app config file is for
database settings, not ingestion sources.

Inspect the effective database, legacy session directories, and active inputs with
`backscroll_config` or `backscroll config --json`. Both expose `database`,
`session_dirs`, and `inputs`. Validation checks prepared-index integrity, not the
input inventory. Markdown manifests use
`decode.format = "markdown_document"` (whole file) or `"markdown_sections"`
(`## ` sections with whole-document fallback); see the authoritative examples
in `docs/input-contract.md#markdown-document-inputs`.

## 4) Agent output contract

Use machine-readable, budgeted output. For MCP, read `structuredContent` when present and check `isError` before interpreting a result. Use `fields: "minimal"` for discovery and `max_tokens` to budget the search result array and context payload; the search budget does not cap the MCP envelope or text representation. `omitted` counts search results from the requested page that did not fit. Minimal MCP results have `source_path`, nullable `uuid`, `ordinal`, and `snippet`; full results use `FilePath`, nullable `UUID`, and `Ordinal`. MCP context returns the same `anchor` / `records` / `truncated` / `omitted` fields as CLI context JSON.

For CLI:

- Robot mode on search emits `result_N_field=value` lines; search string values escape backslash as `\\`, carriage return as `\r`, and newline as `\n`.
- `--robot --fields minimal`: emits `result_N_filepath`, nullable `result_N_uuid`, `result_N_ordinal`, `result_N_content` (bounded snippet), `result_N_score`, `result_N_role`, and `result_N_timestamp`.
- Minimal JSON publishes `source_path`, nullable `uuid`, `ordinal`, and `snippet`. Full JSON uses `FilePath`, nullable `UUID`, and `Ordinal`. Keep each selected result's identity fields together.
- `--fields full`: use only while discovery still needs richer search results; minimal mode already contains both context selector forms.
- `--max-tokens <budget>`: declare and enforce the output budget.
- Context JSON is one `anchor` / `records` / `truncated` / `omitted` envelope. Context robot output uses `anchor_*`, envelope, and zero-based `record_N_*` keys.

`backscroll list` without an explicit scope uses the project inferred from the current working directory. For global recovery or inventory, repeat with `backscroll list --all-projects`. An empty list does not prove indexed history is absent or lost.

For search, list, and patterns, MCP requires exactly one scope: pass the semantic project ID as `project` first (never a filesystem path). The server cannot infer your current project. If the project is unknown, establish it from workspace context where possible; otherwise use `all_projects: true` and note the wider scope. When escalating from a known project after an empty or irrelevant result, **replace** `project` with `all_projects: true`, keeping the rest of the query fixed. The CLI can infer scope from the current working directory or accept `--project` explicitly. In either path, start with ordinary search for prose (or select `content_type: "text"` / `--content-type text` for prose-only results) and choose the tool index for execution artifacts.

Canonical MCP calls (each line is a tool name followed by its JSON arguments; substitute your project, query, and published identity):

```text
backscroll_search {"query":"split FTS index","project":"backscroll","fields":"minimal","max_tokens":2000}
backscroll_search {"query":"split FTS index","all_projects":true,"fields":"minimal","max_tokens":2000}
backscroll_search {"query":"SQLITE_BUSY","project":"backscroll","content_type":"tool","fields":"minimal","max_tokens":1500}
backscroll_context {"uuid":"opaque-result-uuid","before":5,"after":5,"max_tokens":2000}
backscroll_context {"source_path":"/exact/indexed/session.jsonl","ordinal":0,"before":5,"after":5,"max_tokens":2000}
```

Use only one context call per selected hit: UUID first; use the path and ordinal example only for a null UUID. The path is exact, not a glob or a client-local path.

Equivalent CLI retrieval:

```bash
# First query: cwd-inferred project scope.
backscroll search "QUERY" --robot --fields minimal --max-tokens 2000

# Second query: broaden scope explicitly if the first result set is empty or irrelevant.
backscroll search "QUERY" --all-projects --robot --fields minimal --max-tokens 2000

# Execution-shaped queries: commands, flags, errors, paths.
backscroll search "SQLITE_BUSY" --content-type tool --robot --fields minimal --max-tokens 1500

# Preferred when the selected result's UUID is non-null.
backscroll context --uuid "$UUID" --before 5 --after 5 --robot --max-tokens 2000

# Fallback only when that result's UUID is null.
backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 5 --after 5 --robot --max-tokens 2000
```

Assign `UUID`, or `SOURCE_PATH` and `ORDINAL`, from one selected search result. Never combine identity fields from different results or derive an ordinal from display order.

If an explicit project is needed, use a semantic project ID, not a filesystem path:

```bash
backscroll search "split FTS index" --project backscroll --robot --fields minimal --max-tokens 2000
```

Token budget guidance:

- Feature/bug/decision recall: 1500–2000 tokens.
- Cross-project lookup: 2000–3000 tokens.
- Tool/error investigation: 1000–1500 tokens; use literal strings of at least three characters.
- Default ceiling: `max_tokens: 2000` / `--max-tokens 2000` unless a higher budget is justified.

MCP `candidate_limit_reached: true` reports the same retrieval cap as the CLI. Search robot `result_N_truncated=true` / `result_N_omitted=M` means M results from the requested page did not fit the output budget (N is the number emitted). Refine the query, selected source, or budget. Separately, `candidate_limit=200` / `candidate_limit_reached=true` proves an eligible 201st unique non-echo match in at least one unfiltered FTS stream. Unfiltered offsets page only the merged pool of at most 400 candidates; even an empty page may carry that signal. Use narrower scope/query or typed `--content-type` SQL pagination for broader coverage; a larger output budget does not expand the candidate pool. Text/JSON report the cap on stderr, as does robot when cap metadata plus required omission markers cannot fit. Exactly 200 eligible matches is not marked capped.

For explicit lexical term-overload recall, add `relax: true` in MCP or `--relax` in the CLI (for example `backscroll search --text '+violet handshake technique adaptation' --relax --robot --fields minimal --max-tokens 2000`); `+term`/quoted phrases stay protected, scope never widens, and relaxed results report `match_stage`/`dropped_terms`—this does not recover missing vocabulary.

Search is always lexical: prose uses Porter-stemmed BM25, tool text uses trigram
BM25, and unfiltered searches fuse those lexical rankings with RRF. `--relax`
only drops low-IDF terms after a strict zero-result search; it never performs
semantic expansion.

## 5) Query patterns by use case

The shell examples below are CLI equivalents. In MCP, pass the same literal text as `query`, use `content_type: "tool"` for execution artifacts, and broaden scope explicitly only as needed.

### Decision recovery

```bash
backscroll search "should we use RRF or vector" --robot --fields minimal --max-tokens 2000
backscroll search "migration v7 reasoning index" --robot --fields minimal --max-tokens 2000
```

### Error investigation

```bash
backscroll search "SQLITE_BUSY database is locked" --content-type tool --robot --fields minimal --max-tokens 1500
backscroll search "exit code 1" --content-type tool --robot --fields minimal --max-tokens 1500
```

### Feature work recovery

```bash
backscroll search "split FTS index" --robot --fields minimal --max-tokens 2000
backscroll search "backscroll search --robot" --content-type tool --robot --fields minimal --max-tokens 1500
```

### Code pattern lookup

```bash
backscroll search "SearchEngine interface" --robot --fields minimal --max-tokens 1500
```

### Cross-project execution

```bash
backscroll search "go test" --all-projects --content-type tool --robot --fields minimal --max-tokens 1500
```

## Search discipline (hard rules)

1. **Drill the top hit.** If a top-ranked result contains relevant decision keywords, inspect its exact indexed neighborhood before dismissing it by age or hunting another session. Select one result explicitly and keep its published identity together. Treat UUIDs as opaque: if `uuid` is non-null, use it; only if it is null, use that result's exact `source_path` plus `ordinal`.

```bash
# UUID is non-null in the selected result.
backscroll context --uuid "$UUID" --before 5 --after 5 --robot --max-tokens 4000

# UUID is null in the selected result.
backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 5 --after 5 --robot --max-tokens 4000
```

If either selector returns `context_ambiguous`, do not guess or choose by role. Preserve the diagnostic, refine discovery, and prefer a non-null UUID from the intended search result when available. Context returns positional DB neighbors from the same stored source path, ordered by ordinal and then row ID; it does not select a conversational pair by user/assistant roles.

2. **Use the artifact's vocabulary.** For transcripts, logs, reports, and pasted artifacts, query literal speaker names, boilerplate, IDs, exact errors, paths, and the artifact language. A translated or paraphrased query is secondary evidence only.

3. **A failed invocation is a syntax problem first.** For unknown flags, missing arguments, warnings, or path/session resolution errors, check the exposed MCP tool schema or current CLI help, correct the call, and retry once. Never cite one malformed call as tool failure.

```bash
backscroll search --help
backscroll context --help
backscroll list --help
```

4. **Two empty searches prove nothing.** Before concluding content is absent from the index: retry with artifact-literal terms; broaden with `all_projects: true` / `--all-projects`; if exact UUID or source-path-plus-ordinal identity is known, query it with context. Account for freshness: check MCP `sync_status` or CLI warnings about mandatory startup sync and retry when a busy owner finishes. Collect status diagnostics and report the gap. Use `source_path` / `--source-path` to constrain search, but never pass a glob as a context selector.

```bash
backscroll search "literal speaker or error" --all-projects --robot --fields minimal --max-tokens 2000
backscroll search --text "artifact literal" --all-projects --source-path "*SESSION-UUID*" --json --fields minimal --limit 1
backscroll search "literal speaker or error" --all-projects --content-type tool --robot --fields minimal --max-tokens 2000
backscroll context --uuid "$UUID" --before 5 --after 5 --json --max-tokens 4000
backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 5 --after 5 --json --max-tokens 4000
backscroll status
```

Report the source path or UUID, literal probes, scopes used, and full diagnostic output as an indexing gap when the probe remains absent.

5. **Raw-file boundary.** `cat`, `jq`, Python, or filesystem session hunting is not a normal retrieval fallback. Do not use raw JSONL parsing, directory listings for session hunting, or direct file inspection unless the user explicitly authorizes indexing-bug diagnosis after you report the gap and the indexed commands attempted. Database-backed `context` is the exact drill-down path; it reads perennial and recovered SQLite rows without raw fallback.

## 6) Degradation and troubleshooting

**Index stale, locked, or unhealthy:** start with status. If there is evidence of index corruption or wrong FTS routing, run the read-only index health check. It checks document membership without rebuilding the index; it is not a deep audit of every search term. Preserve full output, including warnings and suggestions.

Use `backscroll_status` and, when warranted, `backscroll_validate`; CLI equivalents:

```bash
backscroll status --json
backscroll validate --json
```

If a search warns about scope, content type, or compatibility, follow the hint and rerun a corrected current command once.

**No results:** follow the hard rules: literal artifact vocabulary, all-projects scope, then an exact context probe when published UUID or source-path-plus-ordinal identity exists. `context_not_found` and `context_ambiguous` are diagnostics, not permission to inspect raw files or select by role. Run status, report uncertainty, and do not convert empty rows into proof of absence. An empty search alone is not a reason to run an integrity check or rebuild.

**Tool-query tokenizer limits:** the tool index uses a trigram tokenizer. Prefer exact flags, paths, command names, and error fragments of at least three characters, for example `"--content-type tool"`, `"go test"`, or `"BUSY"`.

**Output truncated by budget:** narrow the query or selected source path, or increase the declared budget. Truncation means the index had more data than fit.

**Database locked:** wait a few seconds and retry. If persistent, identify the locking process before further remediation.

```bash
backscroll status
```

**Explicit index or FTS corruption:** reserve `backscroll_rebuild` / CLI rebuild for corruption repair after diagnostics indicate an index problem; it is not missing-input discovery.

```bash
backscroll rebuild
```

**Stranded database recovery is operator remediation, not a recall fallback.**
Only with explicit operator intent, inspect the plan with `backscroll_recover`
using a trusted **server-local** database path:

```text
backscroll_recover {"from":"/server/path/stranded.db","dry_run":true}
```

The CLI preview is `backscroll recover --from "$STRANDED_DB" --dry-run` on the
CLI host. Apply only when intended: set `dry_run: false` or remove `--dry-run`
respectively. The configured active database must already exist. Dry-run does
not install files or synchronize inputs; apply preserves an active backup,
installs the verified union, then syncs. A `post-recovery sync` error leaves
the replacement installed, not automatically rolled back. Preserve the emitted
active/backup paths and follow `docs/sync.md#recovery-runbook` for restoration.
Migration snapshots retain two validated siblings and are not recovery backups;
see `docs/sync.md#migration-snapshots-and-recovery-backups`.

**Perennial-retention boundary:** indexed records remain available after their
source files expire. The perennial store has no deletion command; troubleshooting
and maintenance must preserve retained records.

## 7) Token budget allocation for agents

| Use case | Budget | Notes |
| --- | ---: | --- |
| Pre-work feature/bug recall | 2000 | First lookup in the session. |
| Refinement | 1000–1500 | Narrow query after first pass. |
| Tool/error investigation | 1000–1500 | Exact command, flag, path, or error. |
| Cross-project reference | 2000 | Wider scope. |
| Decision context | 1500–2000 | Decision prose can be longer. |

Agents should usually spend about 5000 tokens across three or four lookups. Refine before increasing budget.

```bash
backscroll search "query" --all-projects --robot --fields minimal --max-tokens 2000
```

## References

- CLI help: `backscroll search --help`, `backscroll context --help`, `backscroll list --help`, `backscroll patterns --help`, `backscroll annotate --help`.
- Deployable version check: `backscroll --version` (development builds report `dev`). For exact dev provenance, inspect `go version -m "$(command -v backscroll)"` and its `vcs.revision`/`vcs.modified`. `status` reports index/config state, not version or build identity.
- v1.4.0+ search behavior: split FTS indexes; `tool_fts` uses trigram tokenization for exact command/error matching, while `messages_fts` uses porter tokenization for prose. Select with `--content-type`.
- Diagnostic skill: `backscroll-doctor` audits index bugs, gaps, and enhancement candidates.

## Pattern discovery: census, not retrieval

Search answers “find what I can already name.” For discovery — “what recurs that nobody named?” — use census commands. BM25 pattern queries usually yield anecdotes, not counts.

Use `backscroll_patterns` in MCP with `kind`, scope, and the corresponding snake_case arguments (for example, `min_support: 3` or `trend: true`), or the CLI equivalents below.

| Question | CLI command |
| --- | --- |
| What errors recur? | `backscroll patterns --kind templates --min-support 3` |
| What breaks, and is it growing? | `backscroll patterns --kind failures --trend` |
| Where did the user correct me/us? | `backscroll patterns --kind corrections --origin human --min-confidence 0.6` |
| What workflows repeat? | `backscroll patterns --kind sequences --min-support 20 --min-length 3` |
| What runs most for a project? | `backscroll patterns --kind commands --project backscroll` |

Agent-grade census output:

```bash
backscroll patterns --kind corrections --origin human --pending --batch 50 --robot
backscroll patterns --kind commands --all-projects --robot
backscroll patterns --kind sequences --after 2026-01-01 --before 2027-01-01 --json
```

Interpret the complete table returned. The census did the counting; the agent's job is judgment, not sampling.

`--tag` restricts every pattern kind before counting, mining, and pagination;
sequence support/share use only eligible sessions. Sequence date bounds select
timestamped events before mining: `--after` is inclusive (`>=`), `--before`
exclusive (`<`). The example uses `[2026-01-01, 2027-01-01)`; `YYYY-MM-DD`
denotes the start of the UTC date, and unknown timestamps cannot satisfy a bound.
Date bounds apply to every pattern kind on both paths; search accepts YYYY-MM-DD.
Context before/after are neighbor counts, not dates.

For corrections, `--origin human|assistant|system|automation|unknown` is opt-in,
valid only with `--kind corrections`, and filters before pagination. Use
`--origin human` whenever the question is about what the human said. Origin is
parser-backed from native structured records; never infer it from text or a
historical role. An indexed message without sufficient native evidence is
`unknown`. Startup reparse can enrich a historical `unknown` only while its
configured source remains available. Recovery can also enrich `unknown` by
merging a compatible duplicate with proven origin; contradictory proven origins
are rejected. With the flag, text adds `Origin: <value>`, robot adds
`result_N_origin=<value>`, and JSON
candidates add `"Origin":"<value>"`; without it, all three omit that field and
retain their previous shape.

### Classification loop (resumable by construction)

Fetch pending human corrections in MCP (replace `project` with `all_projects: true` only for a global census):

```text
backscroll_patterns {"kind":"corrections","origin":"human","pending":true,"batch":50,"project":"backscroll"}
```

Drill into one candidate with `backscroll_context`; then call `backscroll_annotate` with `kind: "correction"`, `label`, and either `uuid` or `path` plus `ordinal`. For the latter, copy the exact source path into annotation's `path` argument, not `source_path`. Re-fetch to see the remaining pending candidates. CLI equivalent:

```bash
backscroll patterns --kind corrections --origin human --pending --batch 50 --robot

# Use the UUID only when its value is not empty or null.
if [ -n "${UUID:-}" ] && [ "$UUID" != "null" ]; then
  backscroll context --uuid "$UUID" --before 1 --after 1 --robot --max-tokens 2000
  backscroll annotate --uuid "$UUID" --kind correction --label "$LABEL"
else
  backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 1 --after 1 --robot --max-tokens 2000
  backscroll annotate --path "$SOURCE_PATH" --ordinal "$ORDINAL" --kind correction --label "$LABEL"
fi
# Re-run fetch: labeled candidates vanish, so no loop state is needed.
```

Assign `UUID`, `SOURCE_PATH`, and `ORDINAL` from one selected candidate and set `LABEL` to the intended free-form label. A usable UUID is non-null and non-empty. The historical patterns contract can expose a legacy row as `"UUID":""` in JSON or `result_N_uuid=` in robot output; treat either form like null and use the exact published `source_path` plus `ordinal` from that same candidate. Use `context` whenever a candidate already has exact identity; do not approximate its labeling window with ranked search. Context defaults to 5/5 positional DB records (maximum 50 each), does not filter neighbors by role, never reads raw provider files, caps each text at 4000 Unicode code points, and defaults to `--max-tokens 2000` (valid range 64–16384). `context_not_found`, `context_ambiguous`, and `context_budget_too_small` are structured, budget-exempt diagnostics. Record origin is parser-backed and may remain `unknown`.

Full docs: `docs/context.md` and `docs/patterns.md`. Calibration gate before trusting confidences: `docs/eval/corrections-calibration.md`.
