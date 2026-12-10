---
estado: Completed
---
# Search Engine

The search command performs full-text search across all indexed sessions using BM25 relevance ranking. Results include highlighted snippets showing where the query matched. Results are always best-first: rank 1 is the strongest match. For a `--content-type` search the `Score`/`score` field is the raw FTS5 `bm25()` value, which is zero or negative with a more negative value meaning a better match, so rows are ordered by ascending score with row id as a deterministic tiebreaker. An unfiltered search merges the prose and tool indexes by rank position and reports the positive Reciprocal Rank Fusion score instead, where higher is better. `--source-path` is a filter: every executable search example must include positional query text or `--text <query>`.

## CLI Usage

```bash
backscroll search "migration plan"
backscroll search "error handling" --project "backscroll"
backscroll search "architecture" --json
backscroll search "deployment" --robot --max-tokens 2000
backscroll search "refactor" --fields full
backscroll search "artifact literal" --source-path "*/session.jsonl" --robot
```

### Flags

| Flag | Description |
| ------ | ------------- |
| `--project <NAME>` | Filter results to a specific project |
| `--after <YYYY-MM-DD>` | Include timestamps on or after the date (inclusive) |
| `--before <YYYY-MM-DD>` | Include timestamps strictly before the date (exclusive) |
| `--json` | Output as a JSON array |
| `--robot` | Output compact `result_N_field=value` lines |
| `--fields minimal\|full` | Field set to include (default: `minimal`) |
| `--max-tokens <N>` | Approximate token budget for text and robot output; JSON is not contractually truncated |
| `--source-path <PATH_OR_PATTERN>` | Filter a normal text query by indexed `source_path`; exact paths or `*`/SQL `LIKE` patterns |
| `--relax` | Opt in to bounded lexical term dropping after zero rows; all scope filters stay fixed |

## Pagination and candidate pool

Search is ranked discovery, not an exhaustive export. Without `--content-type`,
each FTS stream contributes its first **200 eligible unique non-echo results**
after scope filters, ordered by BM25 score then row ID. RRF (k=60, stable ID
tiebreaks) merges those bounded streams; `--limit` and `--offset` select a page
from that merged pool of at most 400 rows. Increasing the offset cannot reach
stream ranks 201 and later. With `--content-type text|code|reasoning|tool`,
pagination instead applies directly in SQL to the selected content type.
Explicit tool searches retain their existing query-echo inclusion.

The search probes for one additional eligible unique non-echo result per stream,
solely to prove that the candidate limit was reached; the extra result never
enters RRF. Exactly 200 eligible results, duplicates, hidden query echoes, and
out-of-scope matches alone do not prove a cap. The cap signal describes the
result-producing stage, including with `--relax`, and appears on early pages
as well as empty pages beyond the bounded pool. It is not a count of omitted
matches or a promise that a particular later page exists.

JSON and text keep their existing stdout shape and emit a notice on stderr:
`search: unfiltered candidate limit reached (200 eligible results per FTS stream); pagination covers only the bounded merged pool; use --content-type for SQL pagination`.
An empty capped page receives this notice instead of zero-match guidance.
Robot output adds the following metadata, including on an empty capped page:

```text
candidate_limit=200
candidate_limit_reached=true
```

These keys appear only when a cap is proven. They are separate from output-budget
omission markers. The complete escaped robot payload, including both forms of
metadata, shares the token budget. If the candidate metadata and any required
omission record cannot fit, robot stdout is empty and the same cap notice goes
to stderr. Refine scope/query or use typed pagination to reach beyond the
candidate pool; increasing the output budget alone does not expand it.

## Output Formats

`--json` and `--robot` are mutually exclusive; combined flags fail before startup side effects. Genuine zero-match robot results produce zero stdout bytes, with actionable hints on stderr. Empty pages from a proven capped candidate pool carry the metadata or stderr fallback described above.

### Text (default)

Human-readable output with terminal bold for match highlights. Each result uses the exact text-layout envelope emitted by the CLI:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Rank: 1 | Source: session | Role: assistant | Score: -3.63
Path: /home/user/.claude/projects/backscroll/sessions/abc123/session.jsonl
UUID: 8ad0f474-45e8-4cb1-b708-3f6365f5f298
Ordinal: 17
...the migration plan involves three phases...
```

`UUID` and `Ordinal` appear immediately before the result content. `UUID` is `null` when the indexed row has no UUID. Match markers (`>>>` and `<<<` in the raw snippet) are rendered as bold text in the terminal.

### JSON

`--json` emits one JSON array. With `--fields minimal`:

```json
[
  {"source_path": "~/.claude/.../session.jsonl", "uuid": null, "ordinal": 17, "snippet": "...matched text...", "score": -3.63, "role": "assistant", "timestamp": "2026-08-20T12:34:56Z"}
]
```

With `--fields full`, ordinary results encode the existing `models.SearchResult` fields in their Go names (PascalCase):

```json
[
  {
    "Source": "session",
    "Role": "assistant",
    "UUID": null,
    "Ordinal": 17,
    "Content": "...matched text...",
    "FilePath": "~/.claude/.../session.jsonl",
    "Timestamp": "2026-08-20T12:34:56Z",
    "SessionID": "",
    "ProjectPath": "backscroll",
    "Score": -3.63,
    "Tags": null,
    "ContentType": "text",
    "Rank": 1
  }
]
```

Ordinary full-mode fields are: `Source`, `Role`, `UUID`, `Ordinal`, `Content`, `FilePath`, `Timestamp`, `SessionID`, `ProjectPath`, `Score`, `Tags`, `ContentType`, and `Rank`. `UUID` is nullable. `ProjectPath` is a legacy field name; its value is the project identifier (for example `backscroll` or `myproj`), not a filesystem path. Minimal mode uses the snake_case payload (`source_path`, `uuid`, `ordinal`, `snippet`, `score`, `role`, `timestamp`), with nullable `uuid`. After opt-in relaxation, both field sets additionally include `match_stage` and `dropped_terms`; ordinary results omit these keys. Thus the complete full projection is the ordinary field set plus those two conditional provenance fields.

Empty minimal and full responses are both `[]`, including pages beyond the bounded candidate pool.

### Robot

Robot mode emits deterministic `result_N_field=value` lines. Like JSON,
`--fields minimal` is the default and uses the bounded search snippet:

```
result_0_filepath=/home/user/.claude/projects/example/session.jsonl
result_0_uuid=8ad0f474-45e8-4cb1-b708-3f6365f5f298
result_0_ordinal=17
result_0_content=bounded matched snippet
result_0_score=-3.63
result_0_role=assistant
result_0_timestamp=2026-08-20T12:34:56Z
```

Use `--fields full` when the consumer needs the complete indexed content and
metadata:

```
result_0_source=session
result_0_role=assistant
result_0_filepath=/home/user/.claude/projects/example/session.jsonl
result_0_uuid=null
result_0_ordinal=17
result_0_content=complete content with escaped newlines
result_0_project=backscroll
result_0_content_type=text
result_0_timestamp=2026-08-20T12:34:56Z
result_0_score=-3.63
result_0_rank=1
```

In both robot field sets, `result_N_uuid` is the UUID value or the literal `null`, and `result_N_ordinal` is the indexed ordinal. Both lines belong to the same complete, budgeted result group as the other `result_N_*` lines; they are never emitted separately from that result.

No ANSI escape codes. Search robot string values escape backslash as `\\`, carriage return as `\r`, and newline as `\n`, keeping each field on one line for context windows.

Across text, JSON, and robot output, UUID and ordinal expose exact selectors for `backscroll context`. Prefer the UUID when it is present. When UUID is `null`, use the result path plus ordinal: JSON minimal provides `source_path`, JSON full provides `FilePath`, and robot provides `filepath`; pass that path as `--source-path` together with `--ordinal`.

## Token Limiting

The `--max-tokens` flag applies Picokit's approximate token estimator (word count
multiplied by 1.3) to text and robot output. This document does not define a
`--max-tokens` truncation contract for JSON output. `--max-tokens 0` keeps output
unlimited.

Text output includes only complete results in rank order and stops before the
next result would exceed the budget. If the first result does not fit, stdout is
empty. Text output does not emit omission or truncation metadata.

For robot output, once the next complete result group would exceed the limit,
search stops and emits a parseable omission record when that record fits the
remaining budget:

```
result_3_truncated=true
result_3_omitted=7
```

The robot estimator is applied once to the complete escaped payload, including
all fields, the omission record, and any candidate-cap metadata; estimates rounded
independently per line or per result are not added together. Whole trailing
results may be removed to make room for metadata. If even the required metadata
cannot fit, stdout is empty; a proven candidate cap is then reported on stderr.

This is useful when feeding results into context-limited tools.

```bash
backscroll search "decisions" --robot --max-tokens 4000
backscroll search --text "$QUERY" --source-path "$SOURCE_PATH" --robot --fields full --max-tokens 4000
```

The limit is approximate in both budgeted formats: a result is never truncated
mid-output, and search stops before starting a result that would exceed the
budget.

## Query-Echo Handling

Unfiltered search removes direct Backscroll search-tool calls and their
proven paired result rows before merging tool and prose rankings.
This prevents retrieval commands and copied search output from crowding out
historical prose. The same rule applies to both candidate streams, including
after an FTS rebuild.

The command boundary is the canonical direct invocation whose raw command text
starts with the two bare tokens `backscroll` and `search`, recognized per reader
from the raw tool input before serialization:

- Claude: a `Bash` tool call (`Bash command=backscroll search --text needle`;
  tool-name matching is case-insensitive), paired to its `tool_result` by
  `tool_use_id` within the source file.
- Codex: an `exec_command` call whose `cmd` is that command, or a `shell` call
  whose argv is exactly `[<shell>, "-c" | "-lc", "backscroll search --text needle"]` (Codex's
  own direct form, three elements, no other flags), paired to its
  `function_call_output` by `call_id` within the rollout.
- OpenCode: a `bash` tool part whose `state.input.command` is that command;
  the part carries both the input and output rows, so both are marked.
- Pi: a `bash` `toolCall` is recognized by the same text; Pi tool results are not
  indexed, so there is no paired output row.
- Antigravity: a `run_command` call whose `CommandLine` is that command.
  Outputs are marked only after an exact consecutive `GENERIC` batch match
  (the format has no native call IDs).

Other output pairing uses native identity, not adjacency. No reader infers an
output echo from the appearance of robot/JSON output. Explicit `--content-type tool` searches still return both
commands and results. Absolute paths and wrappers such as
`/path/backscroll search --text needle`,
`env backscroll search --text needle`, and, inside a Claude or OpenCode
command string or a Codex `cmd`, `bash -lc "backscroll search --text needle"`
remain ordinary tool results; the Codex argv form above is the only shell form
recognized, and only in that reader. Text that mentions Backscroll and
unrelated tool commands are unchanged. There is no opt-in flag or shell
parsing, query relaxation, or whole-session exclusion.

Migration v21 maintains the split external-content indexes only when indexed
text, row ID, or content type changes. Metadata-only enrichment preserves the
FTS rows and search results; content-type changes move rows between the tool
and prose indexes atomically. Pending echo discovery scans indexed NULL and
echo-zero candidates once, retaining the same strict Go predicate and replay
order. Perennial replays with unchanged prose skip dynamic-stopword refresh.

Migration v15 adds nullable `search_echo` provenance. Already-indexed Claude
session rows with surviving sources reparse through the existing bounded
incremental backfill, even when hashes and file metadata match. This updates
provenance without replacing perennial IDs or stored text. Codex and OpenCode
rows use the UUID-less per-file reload path. An index that stored those calls as
`search_echo=0` before their readers marked echoes re-enters the same bounded
replay while the surviving source still has a serialized direct search call;
paired outputs are marked by identity on that reparse, not by output shape.
While such a source awaits replay, the query-time exclusion already keeps its
zero-valued call rows out of unfiltered result pages and unfiltered `--relax`
IDF counting, recognizing the same serialized forms. The serialized-text
boundary has exactly one owner: `directsearch.IsSerializedDirectSearchCall`
recognizes the stored shapes (`bash`, `exec_command`, `run_command` with
`CommandLine` first, and the Codex
`shell` wrapper, whose JSON-encoded argv is decoded and fed to the same
predicate the reader applies at ingest, with no token-count floor — an
all-escaped argv serializes to just two whitespace-separated tokens). Result
pages apply it directly in Go. IDF counting and requeue detection apply it in
Go over the rows returned by a broad SQL prefilter (`content_type='tool'`,
`search_echo` zero, text containing the literal substring `backscroll`) that
is a provable superset of every accepted shape, so no SQL-side pattern needs
to stay in sync with Go logic. Enumerating the accepted separator
byte-sequences in SQL was provably unbounded (every `unicode.IsSpace` rune
plus JSON escaping) and caused the page/IDF divergences fixed by this
structure.
Subsequent source expiry, `rebuild`, and supported canonical recovery preserve
proven pairing evidence. The general extraction epoch is unchanged.

**Limits:** outputs whose source files expired before their reader recorded
provenance (Claude rows indexed before v15, Codex/OpenCode rows indexed before
their readers marked echoes) lack reliable call linkage and remain searchable;
output shape is never guessed, and this is an accepted, documented limit rather
than a heuristic target. Unpaired outputs, absolute-path calls, and env/shell
wrappers other than the Codex argv form remain unchanged. This is a bounded
improvement to issue #64, not a claim to eliminate every possible echo or
repair unrelated BM25 ordering.

## Query Sanitization

User queries are automatically sanitized before being passed to the FTS5 engine:

1. **Dynamic stopword removal** — Sync stores up to 1000 vocabulary terms ordered by document frequency in `dynamic_stopwords`; the implementation does not apply a percentage threshold. The sanitizer compares lowercased input tokens against that Porter-stemmed vocabulary, so raw inflected words may not match their stored stems. This existing behavior is unchanged by the opt-in feature.
2. **Literal quoting** — Remaining tokens are wrapped in double quotes so special characters (hyphens, colons, parentheses, FTS5 operators like `AND`/`OR`/`NOT`) are treated as literal search terms.
3. **Prefix matching** — Each token gets an FTS5 prefix `*` suffix (e.g., "crash" matches "crashloopbackoff"); this is not arbitrary interior-substring matching.

If all tokens in a query are stopwords, the original query is used unfiltered as a fallback. The FTS5 tokenizer (`porter unicode61`) provides stemming on top of these features.

## Opt-in lexical relaxation

Ordinary searches, including `--relax=false`, retain the existing behavior and output. `--relax` is an opt-in lexical option:

```bash
backscroll search --text 'violet handshake adaptation' --relax --robot --fields minimal --max-tokens 2000
backscroll search --text '+violet handshake technique adaptation' --relax --project example
backscroll search --text '"violet handshake" quartz marker adaptation' --relax --source-path '*/session.jsonl'
```

The deterministic sequence is:

1. Run strict AND search. Unmarked queries keep the existing sanitizer, ranking and snippets. Leading `+term` marks a term that cannot be dropped; quoted spans are protected phrase units. For queries containing these protected units, strict matching keeps every unit without dynamic stopword removal. Quotes preserve FTS phrase order; ordinary unquoted terms retain Porter stemming/prefix matching (trigram matching for tools).
2. Only if that stage has zero eligible rows, drop one **unprotected** term at a time, lowest IDF first. For a fixed corpus, this is highest document frequency first. Frequencies are counted with the actual tokenizer's MATCH expression over the applicable index(es), globally rather than within the result scope (project, path, dates, tags). Unfiltered IDF uses the same echo eligibility as unfiltered result pages: direct Backscroll retrieval-call tool rows (`search_echo=1`, or any serialized invocation accepted by `directsearch.IsSerializedDirectSearchCall` — a `bash command=backscroll search ...`, `exec_command cmd=backscroll search ...`, or `run_command CommandLine=backscroll search ...` prefix, or a serialized Codex `shell` call whose JSON-encoded argv is exactly `[<shell>, "-c" | "-lc", "backscroll search ..."]`, all recognized in Go over a broad substring prefilter since the accepted separator byte-sequences are unbounded for SQL pattern matching) do not inflate document frequency. Explicit `--content-type tool` keeps those rows in both the page and the IDF count. Equal frequencies drop in original query order. Zero-frequency terms have highest IDF and are not specially discarded. A term that appears only in those excluded echo rows is absent from the unfiltered corpus, so its document frequency is 0 and `--relax` drops it last — the same as any other zero-frequency extra term that can prevent recovery at the two-term floor. Each retry still requires every retained unit, bypassing dynamic stopwords so the retained core cannot silently disappear.
3. Stop at the first stage with results, or before fewer than **two distinct unprotected terms** remain. Protected terms are additional to that floor. Case-insensitive repeated spellings count once, and a keep marker on any occurrence protects that unit. Queries with at most two unprotected terms perform strict search only. There is no single-term/empty fallback and no global OR.

Stemming/phrase-expansion stages are skipped: stemming is already available and protected phrases must not weaken. Scope widening is always skipped. Project (including cwd-inferred project), source, source-path, content-type, role, dates, and tags are retained at every stage. Tool searches remain on their trigram index even when relaxation is explicitly requested. Existing unfiltered echo exclusion and cross-index RRF still apply.

Pagination and output budgets do not trigger extra relaxation: an exhausted page of an existing stage stays empty, and truncating a result to fit a budget does not cause a new query. Strict matches are never mixed with relaxed matches because fallback runs only after strict eligibility is empty. The existing index candidate limits and ranking are unchanged.

Opt-in syntax supports up to 32 distinct query units. A leading `+` requires a nonempty term; quoted phrases must be nonempty, balanced, and whitespace-delimited. Inside a phrase, double an inner quote (`""`). Every unit, including a protected term or phrase, must contain at least one Unicode letter or digit; punctuation-only units such as `...`, `&&`, or `::` are rejected rather than counting toward the core without constraining matches. These validations run before database/startup side effects. FTS operator words such as OR remain literal, not executable query syntax. Marker syntax and phrase parsing apply only with `--relax`.

### Provenance and limits

Every relaxed result carries its stage and the cumulative dropped terms. Robot mode adds these lines to the same budgeted result group (minimal and full):

```text
result_0_match_stage=drop-terms
result_0_dropped_terms=["adaptation"]
```

`dropped_terms` is a JSON string array encoded as a robot string: undo robot backslash/CR/LF escaping before JSON decoding. Human output includes `Match stage: drop-terms | Dropped terms: ["adaptation"]` in the result header. JSON adds optional snake_case `match_stage` and `dropped_terms` keys to both existing projections. Strict results have no extra result fields. An empty uncapped result page reports stages tried on **stderr**, for example `strict, drop-terms/1`; stdout retains its normal empty machine-readable shape. Empty capped pages instead carry the candidate-pool signal from the successful stage. Skipped expansion/widening stages are identified as skipped, not as executed searches.

This addresses **recoverable term overload**, not vocabulary invention. In the native regression, the target contains `violet handshake`, while unrelated records make `adaptation` a common term; strict search misses and dropping that term recovers the target. In contrast, the existing synthetic `s2_conversational_paraphrase` and `s5_progressive_refinement` targets share no surviving content terms with their original queries. The refinement `violet handshake` adds new vocabulary; this feature does not promise to recover those zero-overlap cases. An absent, high-IDF extra term can also prevent recovery at the two-term floor. No production p95 or broad semantic-recall gain is claimed from the small fixture corpus.

Regression owners: `cmd/backscroll/search_relaxation_test.go` (native input-to-output recovery and unchanged strict controls), `cmd/backscroll/search_relaxation_echo_idf_e2e_test.go` (unfiltered IDF ignores query-echo rows), `cmd/backscroll/echo_shell_zero_query_gap_test.go` (zero-valued Codex `shell` echoes excluded from unfiltered pages and IDF before replay), `cmd/backscroll/search_relaxation_output_test.go` (budgeted provenance and early validation), `internal/storage/relaxation_test.go` (IDF order, protected core, scope and paging), `internal/storage/relaxation_echo_idf_test.go` (echo-eligibility of unfiltered IDF, including echo-only DF=0 and the boundary-case corpus), and `internal/storage/echo_parity_test.go` (three-way page/IDF/requeue parity over shape × separator-alphabet × leading/trailing runs).

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Search completed (results may be empty) |
| `1` | Error (database not found, query failure) |


## Invocation validation

Search retains one optional positional query (or `--text`); other operational
commands accept no positional operands. Search, list, and patterns reject
simultaneous `--project` and `--all-projects` rather than overriding a scope.
Their independent default scope remains unchanged.

Before startup, search requires nonnegative `--max-tokens` (0 is unlimited).
List requires nonnegative `--recent`, `--limit`, and `--offset`.
List defaults to 20 results; explicit `--limit 0` or `--recent 0` is unlimited.
`--recent` cannot be combined with explicit `--limit` or `--order`;
`--offset` applies after ordering, including with an unlimited limit.
Invalid invocations do not prepare the index, create the startup lock, or sync inputs.
Simultaneous `--json` and `--robot` is rejected before startup; the selected
output mode remains fixed for the invocation.
