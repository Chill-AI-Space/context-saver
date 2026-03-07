# artifacts-mcp

Session artifacts system for Claude Code. Captures context during sessions, makes it queryable after auto-compact.

## Architecture (v3)

Three layers, no JSONL modification, no kill/resume:

- **PostToolUse hook** (`src/artifact-extractor.ts`): Extracts artifacts from every tool call. Deterministic parsing, no LLM.
- **PreCompact hook** (`src/precompact-hook.ts`): Injects preservation instructions into Claude's compact prompt.
- **SessionEnd hook** (`src/session-end-hook.ts`): Marks session ended, starts 24h TTL for artifact cleanup.
- **MCP server** (`src/mcp-server/server.ts`): 3 tools — store_artifact, query_artifacts, get_session_summary.
- **Wrapper** (`bin/cclaude.sh`): Sets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and debug env vars.
- **CLI** (`bin/cbp`): Install/uninstall/enable/disable/verify/status.

## Key files

- `src/artifact-extractor.ts` — PostToolUse hook, extracts file_path/command/error/url/config
- `src/mcp-server/server.ts` — MCP server with stdio transport
- `src/mcp-server/store.ts` — ArtifactStore class, JSONL per-session at `~/.config/artifacts-mcp/sessions/`
- `src/mcp-server/types.ts` — ArtifactType, Artifact, SessionMeta
- `src/precompact-hook.ts` — stdout → compact prompt instructions
- `src/session-end-hook.ts` — marks ended_at, runs cleanup
- `src/config.ts` — Config interface, defaults, loadConfig()
- `bin/cbp` — bash CLI
- `bin/cclaude.sh` — wrapper script

## Claude CLI internals

- Auto-compact is **in-memory** — no JSONL re-reading, no crash risk
- `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`: percentage of effective window (180K). `threshold = floor(180000 * pct/100)`, capped at default (~167K)
- PreCompact hook stdout appended to compact prompt
- PostToolUse receives: session_id, tool_name, tool_input, tool_output, tool_exit_code
- MCP servers registered in `~/.claude.json` under `mcpServers`, spawned as stdio child processes

## Commands

```bash
bin/cbp install     # Register hooks + MCP + alias
bin/cbp verify      # 12 checks
bin/cbp status      # Current state
bin/cbp set-key KEY # Gemini API key
bin/cbp config      # Show config
```

## Debug

```bash
tail -f ~/.config/artifacts-mcp/logs/extractor.log
tail -f ~/.config/artifacts-mcp/logs/precompact.log
```
