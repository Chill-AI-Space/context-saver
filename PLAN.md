# Context Saver v2 — Plan

## Problem

Claude Code auto-compact is lossy and destroys important context.
We want to replace it with smarter compression that preserves relevant info.

**Key constraint:** hook cannot modify Claude's in-memory context. The only way
to make Claude "see" compressed JSONL is to restart the session (resume).

## Architecture

```
User types prompt
       |
       v
 UserPromptSubmit hook
       |
       ├── context < threshold → exit 0 (instant, no delay)
       |
       └── context > threshold:
             1. Save user's prompt to pending file
             2. Compress JSONL on disk (Gemini API)
             3. exit 2 (block prompt, kills claude session)
                    |
                    v
              Wrapper script detects exit
                    |
                    v
              Wrapper sees pending-prompt.txt
                    |
                    v
              Wrapper runs: claude --continue -p "<saved prompt>"
                    |
                    v
              Claude resumes with compressed JSONL + original prompt
              User sees no interruption
```

## Components

### 1. Wrapper script (`cclaude` or alias)

```bash
#!/bin/bash
PENDING=~/.config/context-saver/pending-prompt.txt

while true; do
  if [ -f "$PENDING" ]; then
    PROMPT=$(cat "$PENDING")
    rm "$PENDING"
    claude --continue -p "$PROMPT"
  else
    claude "$@"
  fi
  [ ! -f "$PENDING" ] && break
done
```

- User runs `cclaude` instead of `claude` (or alias claude=cclaude)
- Loop: if pending prompt exists after claude exits → resume with it
- If no pending prompt → normal exit, break loop

### 2. Hook logic (refactor src/index.ts)

Current flow stays mostly the same, but:

- **Read prompt from stdin** — save to `~/.config/context-saver/pending-prompt.txt`
- **Compress JSONL** — same as now (Gemini API)
- **Exit 2** — block the prompt, causing claude to stop
- **Wrapper picks up** — restarts with saved prompt

Important: if compression fails, delete pending file and exit 0 (fail-safe, don't lose prompt).

### 3. Lock file

Prevent double-compression if user sends prompts quickly:
- `~/.config/context-saver/compressing.lock`
- If lock exists → skip, exit 0
- Remove lock after compression done

### 4. Atomic JSONL write

Current `writeFileSync` directly to JSONL is risky. Change to:
- Write to `session.jsonl.tmp`
- Rename `session.jsonl.tmp` → `session.jsonl` (atomic on POSIX)

## Testing

### Automated E2E test (`npm run test:e2e`)

1. Set up a test hook config with low threshold (e.g., 10%)
2. Generate a test session ID (uuid)
3. Launch claude via wrapper: `cclaude -p "Test run <uuid>, confirm you see this"`
4. Hook triggers (threshold is low → always compresses)
5. Hook saves prompt, compresses JSONL, exits 2
6. Wrapper resumes with saved prompt
7. Claude responds in the resumed session
8. **Verify:**
   - Claude's response contains the test UUID (prompt was preserved)
   - Compressed JSONL exists on disk
   - Backup of original JSONL exists
   - Compression log exists with session details
   - No pending-prompt.txt left behind (cleanup)
   - Lock file removed

### What this proves

- Prompt is NOT lost (the main fear)
- Compression actually happened
- Resume works seamlessly
- Cleanup is correct

## File structure after refactor

```
context-saver/
  bin/
    context-saver.js    — hook entry point (unchanged)
    cclaude.sh          — wrapper script
  src/
    index.ts            — main flow (save prompt + compress + exit 2)
    session-finder.ts   — find JSONL (unchanged)
    context-analyzer.ts — analyze context (unchanged)
    compressor.ts       — Gemini compression (unchanged)
    jsonl-editor.ts     — atomic JSONL write (update)
    logger.ts           — logging (unchanged)
    config.ts           — config (unchanged)
  test/
    e2e.ts              — automated E2E test
  PLAN.md
```

## Install flow (for end user)

```bash
git clone ... && cd context-saver
# Add hook to claude settings
claude hooks add UserPromptSubmit "node --experimental-strip-types bin/context-saver.js"
# Add alias
echo 'alias claude="~/path/to/context-saver/bin/cclaude.sh"' >> ~/.zshrc
```

## Edge cases to handle

1. **Gemini API fails** — delete pending file, exit 0, prompt goes through unblocked
2. **JSONL not found** — exit 0, pass through
3. **Already compressing (lock)** — exit 0, pass through
4. **User exits claude manually during compression** — pending file stays, next cclaude launch picks it up
5. **Very long prompt** — pending file can be large, that's ok
6. **Multiple rapid prompts** — lock prevents parallel compression

## Order of implementation

1. Wrapper script (`cclaude.sh`)
2. Refactor `index.ts` — save prompt + exit 2
3. Atomic JSONL write in `jsonl-editor.ts`
4. Lock file logic
5. E2E test
6. Manual testing
