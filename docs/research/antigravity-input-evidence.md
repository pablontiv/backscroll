# Antigravity (AGY) input evidence

Source of native layout and field observations: [issue #238](https://github.com/pablontiv/backscroll/issues/238). The implementation checkout could not enumerate the operator's provider directories; the shapes below are from the issue report, not a second live transcript capture. All checked-in examples are synthetic. No private prompt, tool output, workspace name, or SQLite dump is included.

## Profile layout

A profile may be beneath `~/.t3/userdata/providers/antigravity/<profile>/antigravity-acp/`, or rooted at `~/.gemini/antigravity-cli/`:

```text
<profile>/
  brain/<conversation-id>/.system_generated/logs/
    transcript_full.jsonl  # full, typed args, appended by step_index
    transcript.jsonl       # compact, potentially truncated; not ingested
  conversation_summaries.db
  conversations/*.db      # binary protobuf artifacts; not ingested
```

The profile can have high-fanout data directories (`steps`, `messages`,
`tasks`, `chunks`, `media`, `log`, `conversations`, `mcp`, `builtin`, `cache`).
These are not needed to recover full log text, so the decoder does not descend
into them. An export can contain only the full log and no summary database.

## Relevant fields

| Shape | Fields consumed |
| --- | --- |
| Common log step | `step_index` (integer), `timestamp` (RFC 3339), `type`, `source` |
| `USER_INPUT` / `USER_EXPLICIT` | String `content` with native or T3 harness wrappers |
| `PLANNER_RESPONSE` / `MODEL` | String `content`, readable `thinking`, optional `tool_calls` array with `name` and typed object `args`; `run_command` uses string `args.CommandLine` |
| `GENERIC` / `MODEL` | String `content`, `status`; a `run_command` result can have a `Command exited with code <N>.` header before `Command output:` |
| `conversation_summaries` | `conversation_id` matches the `brain` child name; `workspace_uris` is a JSON array of URIs; nullable `nesting_depth` and `parent_conversation_id` identify subagents |

The full log has no call ID on `tool_calls`. Positional pairing is only applied
when the entire immediately following result batch has the same arity and
consecutive steps. Neither text resembling command output nor a standalone
transcript path proves linkage or session identity. Only a contained, usable
summary row supplies identity and cwd evidence. See
[the input contract](../input-contract.md#antigravity-agy-sessions) for exclusions
and [sync behavior](../sync.md#antigravity-full-transcripts) for enrichment limits.

## Reproducible synthetic coverage

- [`antigravity-full.jsonl`](../../tests/fixtures/antigravity-full.jsonl) includes
  exact wrappers, unknown tags, opt-in reasoning, typed command inputs, matching
  results, stdout resembling a header, and excluded record classes.
- [`antigravity-summaries.sql`](../../tests/fixtures/antigravity-summaries.sql)
  builds a small SQLite summary DB in a temporary profile and covers valid URI
  decoding, both subagent signals, and a non-local URI.
- Reader tests cover matched and unmatched batches, truncation, unavailable
  metadata and root containment. The isolated CLI lifecycle test exercises both
  shipped roots, preset preservation, search and patterns, reasoning replay,
  snapshot replacement, append and non-destructive rebuild.
