# artifacts-mcp

Session artifacts system for Claude Code. Captures context during sessions and indexes all past sessions, making everything queryable after auto-compact and across sessions. Data is tiny (~500 bytes per artifact) with 90-day TTL.

## Architecture

Four hooks + MCP server, no JSONL modification, no kill/resume:

- **UserPromptSubmit hook** (`src/user-input-extractor.ts`): Extracts contacts, URLs, identifiers from user messages.
- **PostToolUse hook** (`src/artifact-extractor.ts`): Extracts artifacts from every tool call. Deterministic parsing, no LLM.
- **PreCompact hook** (`src/precompact-hook.ts`): Enriches artifacts via Gemini Flash (adds descriptions), then injects preservation instructions.
- **SessionEnd hook** (`src/session-end-hook.ts`): Marks session ended, starts 90-day TTL.
- **MCP server** (`src/mcp-server/server.ts`): 3 tools — store_artifact, query_artifacts, get_session_summary. Indexes and searches ALL sessions (not just current), most recent first.
- **Enrichment** (`src/enrichment.ts`): Batch Gemini Flash call to add descriptions to raw artifacts. Triggered by PreCompact.

## Performance

- **Artifact retrieval**: ~0.3ms avg (500 artifacts, in-memory JSONL parse + filter)
- **Extraction (PostToolUse)**: ~100-200ms (Node.js startup, async — doesn't block Claude)
- **User input extraction**: ~100ms (async, doesn't modify prompt)
- **Enrichment (PreCompact)**: ~1-3s (one Gemini Flash call for batch of up to 50 artifacts)

## Artifact types

Auto-extracted (regex): `file_path`, `command`, `error`, `url`, `contact` (email/phone), `identifier` (ticket/IP/API key/account ID), `document` (images/PDFs), `config`

Claude stores explicitly: `decision`, `contact` (with role/company), `code_snippet`, `config` (with context)

Each artifact has `metadata.timestamp` and optionally `metadata.message_uuid` / `metadata.tool_use_id` for linking back to conversation context.

## Key files

- `src/user-input-extractor.ts` — UserPromptSubmit hook
- `src/artifact-extractor.ts` — PostToolUse hook
- `src/enrichment.ts` — Gemini Flash batch enrichment
- `src/precompact-hook.ts` — enrichment trigger + compact instructions
- `src/mcp-server/server.ts` — MCP server (cross-session search across all indexed sessions)
- `src/mcp-server/store.ts` — ArtifactStore class, JSONL per-session
- `src/mcp-server/types.ts` — ArtifactType, Artifact, SessionMeta
- `bin/cbp` — bash CLI (install/verify/status/set-key/index)
- `bin/cclaude.sh` — wrapper (AUTOCOMPACT_PCT, debug env)

## Cross-session search

`query_artifacts` searches across ALL indexed sessions (not just the current one), returning results most recent first. This means decisions, contacts, and context from past sessions are always available — even after compaction or session restart.

- **TTL**: 90 days from session end (data is tiny, ~500 bytes per artifact)
- **Scope**: all sessions under `~/.config/artifacts-mcp/sessions/`

## Indexing old sessions

To retroactively index existing Claude Code sessions from `~/.claude/projects/`:

```bash
cbp index
```

This scans past conversation JSONL files and extracts artifacts into the artifacts-mcp session store. Run once after install to bootstrap history.

## Artifact store stats

~79K artifacts across ~600 sessions. Updated: 2026-03-08

- **~23K** URLs
- **~24K** commands
- **~13K** contacts (emails/phones)
- **~12K** file paths
- **~2K** documents
- **~2K** errors
- **~2K** identifiers (tickets/IPs/keys)
- **~500** configs
## Debug

```bash
tail -f ~/.config/artifacts-mcp/logs/extractor.log    # PostToolUse
tail -f ~/.config/artifacts-mcp/logs/user-input.log   # UserPromptSubmit
tail -f ~/.config/artifacts-mcp/logs/precompact.log   # PreCompact + enrichment
tail -f ~/.config/artifacts-mcp/logs/mcp-calls.log    # MCP tool calls
```
