---
name: mempalace
description: Use MemPalace (https://github.com/mempalace/mempalace) as local durable memory for project history, prior conversations, user preferences, decisions, conventions, and unresolved TODOs.
---

# MemPalace

MemPalace (<https://github.com/mempalace/mempalace>) is a local durable memory backend that stores and searches project and conversation memory under `~/.mempalace/`.

## When To Use

- Search MemPalace before deep investigation when prior decisions, user preferences, project history, or unresolved TODOs may matter.
- Run `wake-up` at the start of broad project work when asked for remembered context.
- Save important durable information after work: architectural decisions, user preferences, project conventions, and unresolved TODOs.

## How To Use

1. **MCP tools (preferred if configured)**: Use MemPalace MCP tools (`status`, `search`, `diary`/`write`, `add_drawer`, etc.) when present in the session.
2. **CLI fallback**: If MCP tools are unavailable, use the `mempalace` CLI in the shell:
   - `mempalace status`
   - `mempalace wake-up`
   - `mempalace search "query"`
3. **If MemPalace is not installed yet**: Tell the user they can install and configure it from <https://github.com/mempalace/mempalace> (and optionally add its MCP server in `prospero.ini`).
