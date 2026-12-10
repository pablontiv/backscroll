---
name: backscroll
description: "Use proactively before feature, bug, test, refactor, or decision work that may have prior history, and whenever earlier sessions, conversations, commands, errors, or decisions from Claude Code, Pi, OMP, OpenCode, Codex CLI, or Antigravity (agy) may matter. Spanish triggers include 'sesiones anteriores', 'lo que hablamos', 'qué decidimos', 'ya lo hicimos', 'qué hicimos con', 'qué error dio', 'dónde corrí', 'historial de sesiones', and 'busca en sesiones'."
user-invocable: true
---

# Backscroll

Prefer Backscroll MCP tools when available; no local binary is required. Before work, or for a question like “¿qué decidimos en Antigravity (agy)?”, call `backscroll_search` with the topic as `query`, the semantic `project` ID, `fields: "minimal"`, and `max_tokens: 2000`. Use `content_type: "tool"` for commands or errors. If needed, replace `project` with `all_projects: true`. Drill into one hit with `backscroll_context`: use its opaque `uuid`, or only if null, its exact `source_path` plus `ordinal`. Empty results do not prove absence.

If MCP is unavailable, use the CLI fallback (`--robot` or `--json`). For the full instructions for both paths and host-local bootstrap, execute `backscroll skill` as a standalone command when the binary is available and follow the complete instructions printed to stdout.
