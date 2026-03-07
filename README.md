# compact-by-parts

Smart context compression for Claude Code. Prevents lossy auto-compact by compressing old conversation chunks via Gemini while preserving information relevant to your recent work.

## Why

When context grows too large, Claude Code silently runs "auto-compact" which destroys important context — file contents, debugging history, architectural decisions. **compact-by-parts** compresses selectively: old, fat chunks get compressed via Gemini, recent context stays intact. Your session continues seamlessly.

## Quick start

```bash
git clone https://github.com/user/compact-by-parts.git ~/compact-by-parts
cd ~/compact-by-parts
bin/cbp install
source ~/.zshrc
```

That's it. The installer:
1. Checks prerequisites (Node 22+, Claude CLI, Gemini API)
2. Registers the hook in `~/.claude/settings.json`
3. Sets up `claude` alias → wrapper script (for seamless resume)
4. Adds `bin/` to PATH (so `cbp` works from anywhere)
5. Creates kill switch file (`~/.config/compact-by-parts/enabled`)
6. Runs 10 verification checks

## How it works

```
You type a prompt
       |
       v
 Hook fires (UserPromptSubmit)
       |
       +-- Context below threshold --> pass through (zero delay)
       |
       +-- Context above threshold:
             1. Back up session JSONL
             2. Compress fat chunks via Gemini
             3. Write compressed JSONL (atomic)
             4. Kill Claude, save your prompt
             5. Wrapper auto-resumes with saved prompt
             --> You continue as if nothing happened
```

**Your prompt is never lost.** Saved to disk before compression starts. If anything fails, the hook falls through silently.

## Prerequisites

- **Node.js 22+** (for `--experimental-strip-types`)
- **Claude Code CLI** (`claude` command)
- **Gemini API access** — one of the options below

### Gemini API setup

**Option A — API key (easiest, recommended for most users):**

Get a free key from https://aistudio.google.com/apikey, then:

```bash
cbp set-key YOUR_KEY_HERE
```

The key is saved to `~/.config/compact-by-parts/config.json` and verified automatically.

**Option B — Environment variable:**

```bash
export GEMINI_API_KEY="YOUR_KEY_HERE"
```

**Option C — Google Cloud ADC (higher rate limits, needs gcloud):**

```bash
gcloud auth application-default login \
  --scopes="https://www.googleapis.com/auth/cloud-platform"
```

## CLI tool: `cbp`

All management through one command: `bin/cbp`

### Setup

| Command | What it does |
|---------|-------------|
| `cbp install` | Register hook, set up alias, check prerequisites, verify |
| `cbp uninstall` | Remove hook and alias |
| `cbp verify` | Run 10 installation checks |

### Control

| Command | What it does |
|---------|-------------|
| `cbp enable` | Turn on compression (creates kill switch file) |
| `cbp disable` | Turn off — hook passes through silently |
| `cbp status` | Show state: enabled, hook, alias, API, stats |

### API

| Command | What it does |
|---------|-------------|
| `cbp set-key <key>` | Save Gemini API key to config (easiest setup) |

### Operations

| Command | What it does |
|---------|-------------|
| `cbp compress <session-id>` | Manually compress a session |
| `cbp restore [session-id]` | Restore session from backup (lists available if no ID) |
| `cbp cleanup` | Remove stale lock/pending files |
| `cbp config` | Show current configuration |
| `cbp test` | Run automated resume test |

### Examples

```bash
# Check everything is working
cbp status

# Something broke? Restore the session
cbp restore f7a5238a

# Compression stuck? Clear stale files
cbp cleanup

# Don't want compression for a while
cbp disable

# Re-enable later
cbp enable
```

## Configuration

All settings in `~/.config/compact-by-parts/config.json`. Create this file to override defaults:

```bash
# View current config with sources
cbp config
```

### Key settings

```jsonc
{
  // When to trigger (% of 200K context window)
  "contextThresholdPercent": 50,

  // Minimum chunk size to compress (chars)
  "minChunkSizeChars": 10000,

  // Keep last N messages untouched
  "skipLastNMessages": 5,

  // Target compression ratio (0.2 = keep ~20%)
  "targetCompressionRatio": 0.2,

  // Gemini model for compression
  "geminiModel": "gemini-2.0-flash",

  // Parallel API calls
  "maxConcurrentCompressions": 3,

  // Cooldown between compressions (minutes)
  "cooldownMinutes": 2
}
```

### Presets

**Aggressive** — compress early, compress hard:
```json
{ "contextThresholdPercent": 30, "targetCompressionRatio": 0.15, "minChunkSizeChars": 5000 }
```

**Conservative** — only when nearly full:
```json
{ "contextThresholdPercent": 80, "targetCompressionRatio": 0.4, "skipLastNMessages": 10 }
```

## Safety

- **No prompt loss**: saved to disk before compression
- **Atomic writes**: JSONL written to `.tmp` then renamed
- **Backups**: original JSONL backed up before modification
- **Kill switch**: `cbp disable` instantly turns off without uninstalling
- **Fail-safe**: any error → silent pass-through, no blocked prompts
- **Cooldown**: per-session cooldown prevents re-triggering
- **Content preservation**: tool_use blocks never modified, content types preserved (string stays string, array stays array)

## Restoring a session

If compression breaks a session:

```bash
# List available backups
cbp restore

# Restore specific session (first 8 chars of ID is enough)
cbp restore f7a5238a

# Then resume
cd ~/your-project && claude --resume 'f7a5238a-...' --dangerously-skip-permissions
```

## Troubleshooting

### Hook doesn't trigger
```bash
cbp verify    # Run all checks
cbp status    # Check enabled state
```

### "Failed to get access token from gcloud ADC"
```bash
gcloud auth application-default login
```

### Claude stops but doesn't resume
The wrapper alias isn't active:
```bash
type claude              # Should show cclaude.sh path
source ~/.zshrc          # Reload alias
```

### Compression stuck / lock file
```bash
cbp cleanup              # Remove stale files
```

### Want to disable temporarily
```bash
cbp disable              # Instant, no uninstall needed
cbp enable               # Turn back on
```

## File structure

```
compact-by-parts/
  bin/
    cbp                 -- CLI tool (install, manage, verify, restore)
    compact-by-parts.js -- hook entry point
    cclaude.sh          -- wrapper for seamless resume
    restorer.sh         -- launchd daemon for resume (alternative to wrapper)
  src/
    index.ts            -- main: threshold check -> compress -> kill -> resume
    session-finder.ts   -- finds active JSONL by CWD
    context-analyzer.ts -- parses JSONL, finds fat chunks
    compressor.ts       -- Gemini API calls (Vertex AI or API key)
    jsonl-editor.ts     -- atomic JSONL modification
    compress-session.ts -- standalone compressor (no kill/resume)
    logger.ts           -- compression logs
    config.ts           -- config loading, defaults
```

## Runtime files

| File | Purpose | Lifetime |
|------|---------|----------|
| `~/.config/compact-by-parts/enabled` | Kill switch | Permanent until disabled |
| `~/.config/compact-by-parts/config.json` | User configuration | Permanent |
| `~/.config/compact-by-parts/cooldowns/<id>.txt` | Per-session cooldown | Auto-expires |
| `~/.config/compact-by-parts/backups/*.jsonl` | Original JSONL backups | Permanent |
| `~/.config/compact-by-parts/logs/*.json` | Compression logs | Permanent |
| `~/.config/compact-by-parts/compressing.lock` | Prevents parallel compression | Deleted after compression |
| `~/.config/compact-by-parts/pending-*.txt` | Resume state files | Deleted after resume |

## Manual setup (without `cbp install`)

If you prefer to set things up manually:

### 1. Register the hook

Add to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node --experimental-strip-types /FULL/PATH/TO/compact-by-parts/bin/compact-by-parts.js",
            "timeout": 120000
          }
        ]
      }
    ]
  }
}
```

If you already have `UserPromptSubmit` hooks, add the entry to the existing `hooks` array.

> Use the **full absolute path**. Relative paths won't work because the hook runs from Claude's CWD.

> The `timeout` must be high enough for Gemini compression (120000ms = 2 minutes).

### 2. Set up the wrapper

```bash
# Add to ~/.zshrc (or ~/.bashrc)
alias claude="/FULL/PATH/TO/compact-by-parts/bin/cclaude.sh"
export PATH="/FULL/PATH/TO/compact-by-parts/bin:$PATH"
source ~/.zshrc
```

### 3. Enable

```bash
mkdir -p ~/.config/compact-by-parts
touch ~/.config/compact-by-parts/enabled
```

### 4. Verify

```bash
cbp verify
```

## Uninstall

```bash
cbp uninstall
# Optionally remove data:
rm -rf ~/.config/compact-by-parts
```
