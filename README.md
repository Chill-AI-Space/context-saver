# context-saver

Prevents Claude Code's lossy auto-compact by compressing context through Gemini before the threshold is hit.

When context grows too large, Claude Code silently runs "auto-compact" which destroys important context — file contents, debugging history, architectural decisions. **context-saver** intercepts this by compressing old conversation chunks via Gemini while preserving information relevant to your recent questions, then seamlessly resumes your session.

## How it works

```
You type a prompt
       │
       ▼
 UserPromptSubmit hook fires
       │
       ├── Context below threshold → exit 0 (instant, zero delay)
       │
       └── Context above threshold:
             1. Shows warning: "⚠ CONTEXT LIMIT APPROACHING"
             2. Saves your prompt + session ID to disk
             3. Backs up original session JSONL
             4. Sends fat chunks to Gemini for smart compression
             5. Writes compressed JSONL (atomic rename)
             6. Exits with code 2 (blocks prompt, stops Claude)
                    │
                    ▼
              Wrapper script (cclaude.sh) detects exit
                    │
                    ▼
              Runs: claude --resume <session_id> -p "your saved prompt"
                    │
                    ▼
              Claude loads compressed JSONL, processes your original prompt
              You continue as if nothing happened
```

**Your prompt is never lost.** It's saved to disk before compression starts. If anything fails, the hook falls back to `exit 0` (pass through) — your prompt goes through unmodified.

## Prerequisites

- **Node.js 22+** (for `--experimental-strip-types`)
- **Claude Code CLI** (`claude` command)
- **Gemini API access** (one of the options below)

## Installation

### Step 1: Clone

```bash
git clone https://github.com/user/context-saver.git ~/context-saver
cd ~/context-saver
```

### Step 2: Set up Gemini API access

The hook calls Gemini to compress chunks. Pick one method:

**Option A — Google Cloud ADC (recommended, higher rate limits):**

```bash
gcloud auth application-default login \
  --scopes="https://www.googleapis.com/auth/cloud-platform"
```

If you have a specific GCP project:
```bash
export GOOGLE_CLOUD_PROJECT="your-project-id"
```

**Option B — Gemini API key:**

Get a key from https://aistudio.google.com/apikey, then:

```bash
mkdir -p ~/.config/context-saver
echo "YOUR_KEY_HERE" > ~/.config/context-saver/gemini-key.txt
```

Or set the environment variable:
```bash
export GEMINI_API_KEY="YOUR_KEY_HERE"
```

**Verify it works:**

```bash
# Should print config without errors
node --experimental-strip-types bin/context-saver.js --config
```

### Step 3: Register the hook

Add context-saver to Claude Code's hooks in `~/.claude/settings.json`.

**If you have no existing hooks:**

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node --experimental-strip-types /FULL/PATH/TO/context-saver/bin/context-saver.js",
            "timeout": 120000
          }
        ]
      }
    ]
  }
}
```

**If you already have UserPromptSubmit hooks,** add context-saver to the existing `hooks` array:

```json
"UserPromptSubmit": [
  {
    "hooks": [
      {
        "type": "command",
        "command": "your-existing-hook.sh",
        "timeout": 10000
      },
      {
        "type": "command",
        "command": "node --experimental-strip-types /FULL/PATH/TO/context-saver/bin/context-saver.js",
        "timeout": 120000
      }
    ]
  }
]
```

> **Important:** Use the **full absolute path** to `bin/context-saver.js`. Relative paths won't work because the hook runs from Claude's CWD, not the repo directory.

> **Important:** The `timeout` must be high enough for Gemini compression (120000ms = 2 minutes). Default hook timeout is too short.

### Step 4: Set up the wrapper script

The wrapper handles seamless session resume after compression. Without it, Claude will just stop after exit 2 and you'd have to manually resume.

```bash
# Add alias to your shell config
echo 'alias claude="/FULL/PATH/TO/context-saver/bin/cclaude.sh"' >> ~/.zshrc
source ~/.zshrc
```

The wrapper preserves these flags across restarts:
- `--dangerously-skip-permissions`
- `--verbose`
- `--debug`

So `claude --dangerously-skip-permissions` will keep that flag after compression + resume.

### Step 5: Verify installation

```bash
# 1. Check config loads correctly
node --experimental-strip-types ~/context-saver/bin/context-saver.js --config

# 2. Check the alias works
which claude  # Should show your cclaude.sh path, not the original binary
type claude   # Should show: claude is an alias for /path/to/cclaude.sh

# 3. Check settings.json has the hook
cat ~/.claude/settings.json | grep context-saver

# 4. Start Claude — if context is below threshold, you'll see nothing (that's correct)
# If context is above threshold, you'll see the compression banner
claude --dangerously-skip-permissions
```

## Configuration

All settings live in `~/.config/context-saver/config.json`. Create this file to override defaults. Any key not specified uses the default value.

### View current config

```bash
node --experimental-strip-types bin/context-saver.js --config
```

Output shows all values with `(custom)` marker for overridden ones:

```
 context-saver configuration
  Config file: /Users/you/.config/context-saver/config.json

  [Trigger]
    contextThresholdPercent: 50
    maxContextTokens: 200000
    ...
```

### Full config reference

Create `~/.config/context-saver/config.json`:

```jsonc
{
  // ── Trigger ──────────────────────────────────────────
  // Compress when context exceeds this % of max window
  "contextThresholdPercent": 50,
  // Claude's max context window in tokens
  "maxContextTokens": 200000,
  // Only compress chunks larger than this (chars)
  "minChunkSizeChars": 10000,
  // Don't compress the last N messages (keep recent context intact)
  "skipLastNMessages": 5,

  // ── Compression ──────────────────────────────────────
  // Relevance weights for recent user messages [newest → oldest]
  // Higher weight = more important to preserve related info
  "relevanceWeights": [1.0, 0.5, 0.25],
  // Target size after compression (0.2 = keep ~20% of original)
  "targetCompressionRatio": 0.2,
  // Max chars from a chunk to include in Gemini prompt
  "maxChunkCharsForPrompt": 100000,
  // Max chars to extract from each user message for relevance context
  "maxUserMessageChars": 2000,

  // ── Gemini API ───────────────────────────────────────
  // Model used for compression (flash is fast and cheap)
  "geminiModel": "gemini-2.0-flash",
  // Low temperature for deterministic compression
  "geminiTemperature": 0.1,
  // Max output tokens per compression call
  "geminiMaxOutputTokens": 8192,
  // Number of retries on rate limit (429)
  "geminiRetries": 2,
  // Base delay between retries in ms (multiplied by attempt number)
  "geminiRetryDelayMs": 5000,
  // Max parallel Gemini API calls
  "maxConcurrentCompressions": 3,

  // ── Storage ──────────────────────────────────────────
  // Backup original JSONL before compression
  "backupEnabled": true,
  // Where to store compression logs
  "logsDir": "~/.config/context-saver/logs",
  // Where to store JSONL backups
  "backupsDir": "~/.config/context-saver/backups"
}
```

### Preset: aggressive (compress early and hard)

```json
{
  "contextThresholdPercent": 30,
  "targetCompressionRatio": 0.15,
  "minChunkSizeChars": 5000
}
```

### Preset: conservative (only when nearly full)

```json
{
  "contextThresholdPercent": 80,
  "targetCompressionRatio": 0.4,
  "skipLastNMessages": 10
}
```

## What you see

When context is below threshold — nothing. Zero overhead, instant pass-through.

When compression triggers:

```
  ⚠  CONTEXT LIMIT APPROACHING — RISK OF CONTEXT LOSS

  Context usage: 142,500 / 200,000 tokens (71.3%)
  Threshold:     50%

  Claude's auto-compact would destroy important context.
  Compressing 4 chunks (187 KB) via gemini-2.0-flash...
  Estimated time: ~15s. Your prompt is saved and will be replayed.
```

After compression:

```
  ✓  COMPRESSION COMPLETE — context preserved

  Context: 71.3% → ~38.2% (freed ~24,300 tokens)
  Chunks:  4 compressed, 78.5% reduction
  Time:    12.3s
           assistant line 12: 48KB → 9KB (-81.2%)
           user line 25: 32KB → 7KB (-78.1%)
           ... and 2 more
  Backup:  session-2026-03-06T10-30-00-000Z.jsonl

  Resuming session with your saved prompt...
```

Then your session resumes automatically with the original prompt.

## File structure

```
context-saver/
  bin/
    context-saver.js    — hook entry point (also: --config)
    cclaude.sh          — wrapper for seamless resume
  src/
    index.ts            — main: threshold check → save prompt → compress → exit 2
    session-finder.ts   — finds active JSONL by CWD
    context-analyzer.ts — parses JSONL, finds fat chunks, extracts user questions
    compressor.ts       — Gemini API calls (Vertex AI or API key)
    jsonl-editor.ts     — atomic JSONL backup & write
    logger.ts           — compression logs & user-facing summary
    config.ts           — config loading, defaults, --config display
  test/
    e2e.ts              — end-to-end test
```

## Runtime files

| File | Purpose | Lifetime |
|------|---------|----------|
| `~/.config/context-saver/config.json` | User configuration | Permanent |
| `~/.config/context-saver/pending-prompt.txt` | Saved prompt during compression | Deleted after resume |
| `~/.config/context-saver/pending-session.txt` | Session ID for `--resume` | Deleted after resume |
| `~/.config/context-saver/pending-flags.txt` | CLI flags (e.g. `--dangerously-skip-permissions`) | Deleted after resume |
| `~/.config/context-saver/compressing.lock` | Prevents parallel compression | Deleted after compression |
| `~/.config/context-saver/logs/*.json` | Compression logs | Permanent (review/debug) |
| `~/.config/context-saver/backups/*.jsonl` | Original JSONL backups | Permanent (safety net) |

## Safety guarantees

- **No prompt loss**: prompt is saved to disk *before* compression starts
- **Fail-safe**: if compression fails at any point → pending files cleaned up → `exit 0` → prompt passes through unblocked
- **Atomic writes**: JSONL written to `.tmp` then renamed (POSIX atomic operation)
- **Backups**: original JSONL backed up before any modification
- **Lock file**: prevents double-compression from rapid prompts
- **No hook conflicts**: context-saver coexists with other `UserPromptSubmit` hooks — they run independently

## Troubleshooting

### Hook doesn't trigger

1. Check the hook is registered: `grep context-saver ~/.claude/settings.json`
2. Check Node.js version: `node --version` (need 22+)
3. Test manually: `echo '{"prompt":"test","cwd":"/tmp"}' | node --experimental-strip-types bin/context-saver.js`
4. Context might be below threshold — check with `--config` and lower `contextThresholdPercent` to test

### "Failed to get access token from gcloud ADC"

Set up Gemini auth (see Step 2). Either:
- `gcloud auth application-default login`
- Or set `GEMINI_API_KEY` / write to `~/.config/context-saver/gemini-key.txt`

### Claude stops but doesn't resume

The wrapper (`cclaude.sh`) isn't active. Check:
- `type claude` — should show the alias, not `/Users/you/.local/bin/claude`
- If running claude directly (not via alias), resume manually: `claude --resume <session_id>`

### Compression takes too long

Reduce work per trigger:
```json
{
  "maxConcurrentCompressions": 5,
  "minChunkSizeChars": 20000,
  "maxChunkCharsForPrompt": 50000
}
```

### Want to disable temporarily

Remove or comment out the hook in `~/.claude/settings.json`. The wrapper alias is harmless without the hook (just passes through to `claude`).

## Testing

```bash
npm run test:e2e
```

Runs an end-to-end test:
1. Sets threshold to 1% (forces compression)
2. Launches claude via wrapper with a UUID prompt
3. Verifies UUID appears in response (prompt was preserved)
4. Checks cleanup (no leftover pending/lock files)
5. Verifies compression logs and backups exist

## Uninstall

```bash
# 1. Remove hook from ~/.claude/settings.json (delete the context-saver entry)

# 2. Remove alias from ~/.zshrc
# Delete the line: alias claude="/path/to/context-saver/bin/cclaude.sh"

# 3. (Optional) Remove config and data
rm -rf ~/.config/context-saver

# 4. (Optional) Remove the repo
rm -rf ~/context-saver
```
