# compact-by-parts

Claude Code hook that compresses context via Gemini before auto-compact threshold.

## Architecture

- **Hook** (`bin/compact-by-parts.js` → `src/index.ts`): UserPromptSubmit hook. Checks context usage, compresses fat chunks via Gemini, kills Claude, saves prompt for resume.
- **Wrapper** (`bin/cclaude.sh`): Wraps `claude` command. After hook kills Claude, wrapper auto-resumes with saved prompt.
- **CLI** (`bin/cbp`): Bash script for install/uninstall/enable/disable/restore/verify.
- **Standalone compressor** (`src/compress-session.ts`): Compresses a JSONL without kill/resume. Safe to run from within Claude.

## Key constraints (CRITICAL)

These were learned through debugging — violating them breaks `--resume`:

1. **Never modify `tool_use` blocks** — changing input breaks Claude's internal validation
2. **Preserve content types** — if `message.content` is a string, keep it string. If array, keep array. Claude CLI handles them differently internally.
3. **Preserve `tool_result` structure** — only replace the `content` field inside the block, keep `tool_use_id` and other fields intact.
4. **Atomic writes** — always write to `.tmp` then `rename()`. Never write directly to active JSONL.
5. **Each resume attempt adds lines** — failed resumes leave junk in JSONL. Always restore from pristine backup before retrying.

## JSONL format

Session files: `~/.claude/projects/<cwd-as-dashes>/<session-id>.jsonl`

Line types: `user`, `assistant`, `system`, `queue-operation`, `file-history-snapshot`, `last-prompt`, `progress`, `attachment`

Content can be:
- `string` — plain text (user messages)
- `array` — content blocks: `{type: "text"|"tool_use"|"tool_result"|"thinking"|"tool_reference"|"image"}`
- `null`/`undefined` — system messages

## Config

`~/.config/compact-by-parts/config.json` — overrides defaults from `src/config.ts`

## Commands

```bash
bin/cbp install      # Full setup
bin/cbp verify       # 10 checks
bin/cbp enable       # Turn on (creates ~/.config/compact-by-parts/enabled)
bin/cbp disable      # Turn off
bin/cbp status       # Show state
bin/cbp restore <id> # Restore from backup
bin/cbp compress <id> # Manual compression
bin/cbp cleanup      # Remove stale files
```

## Testing

```bash
bash test-resume.sh           # Automated: create session → modify → resume → SIGTERM → resume
bin/cbp compress <session-id>  # Manual compression test (safe, no kill)
```

## Gemini API

Uses Vertex AI (gcloud ADC) with fallback to API key. Config in `src/compressor.ts`.
Default model: `gemini-2.0-flash`. Configurable via `geminiModel` in config.json.
