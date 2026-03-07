# Compact by Parts v3 — Architecture & Strategy

## Problem Statement

compact-by-parts v2 compresses old conversation chunks via Gemini, writes the compressed JSONL, kills Claude, and resumes. This approach has two fatal flaws:

1. **Crash on resume**: Claude CLI's TUI crashes with `_.reduce is not a function` when re-rendering MCP tool results after resume
2. **Compression gets overwritten**: Claude operates in-memory; on resume it reconstructs messages from internal state and may revert our changes

**Root cause**: We're fighting against Claude's architecture instead of working with it. Claude's JSONL is an append-only log. Claude never re-reads it mid-session. Modifying it while Claude runs is pointless; killing Claude to force a re-read triggers rendering bugs.

---

## Claude CLI Internals (reverse-engineered from v2.1.71)

### Context Window Math

```
maxContextTokens           = 200,000  (standard models)
outputBuffer               = min(maxOutputTokens, 20,000) = 20,000
effectiveWindow            = maxContextTokens - outputBuffer = 180,000

defaultAutoCompactThreshold = effectiveWindow - 13,000 = 167,000  (~92.8%)
warningThreshold           = effectiveWindow - 20,000 = 160,000
blockingLimit              = maxContextTokens - 3,000 = 197,000
```

System prompts and tool definitions are NOT subtracted from these numbers — they're already counted in the API's `input_tokens` response.

### How Auto-Compact Works

1. **Trigger check**: After each assistant response, Claude checks if `currentTokens >= autoCompactThreshold`
2. **Token source**: Uses `message.usage.input_tokens` from the last API response (not local counting)
3. **PreCompact hooks fire** (stdout = additional instructions for the summary prompt)
4. **Claude generates summary** via API call with a detailed 9-section prompt
5. **Compact boundary marker** appended to JSONL (type: "system", subtype: "compact_boundary")
6. **Summary message** appended after boundary (type: "user", isCompactSummary: true)
7. **Recently-read files** are re-read from disk (up to 5)
8. **In-memory messages** replaced: only boundary + summary + new messages kept
9. Session continues seamlessly — no kill, no resume, no crash

**Key insight**: Auto-compact operates entirely in-memory. The JSONL retains all messages (pre and post compact), but only messages after the last `compact_boundary` are sent to the API.

### Compact Boundary Format (real example)

```jsonl
{"parentUuid":null,"logicalParentUuid":"<last-msg-uuid>","isSidechain":false,"type":"system","subtype":"compact_boundary","content":"Conversation compacted","isMeta":false,"timestamp":"2026-02-23T10:57:18.719Z","uuid":"<new-uuid>","level":"info","compactMetadata":{"trigger":"auto","preTokens":172870}}
{"parentUuid":"<boundary-uuid>","type":"user","message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<summary>\n...\n</summary>\n\nIf you need specific details from before compaction...\nContinue the conversation from where it left off..."},"isVisibleInTranscriptOnly":true,"isCompactSummary":true,"uuid":"<summary-uuid>","timestamp":"2026-02-23T10:57:18.720Z"}
```

**UUID chain**: boundary.logicalParentUuid → last message before compact. summary.parentUuid → boundary.uuid. Next message.parentUuid → summary.uuid.

**Detection**: `msg.type === "system" && msg.subtype === "compact_boundary"`

**Slicing**: On resume/API call, Claude finds the last compact_boundary and only sends messages from that point forward.

### Auto-Compact Summary Prompt (9 sections)

Claude's built-in compact prompt asks for:

1. **Primary Request and Intent** — all explicit user requests
2. **Key Technical Concepts** — technologies, frameworks
3. **Files and Code Sections** — specific files, code snippets, why each matters
4. **Errors and Fixes** — all errors and resolutions
5. **Problem Solving** — problems solved, ongoing troubleshooting
6. **All User Messages** — every non-tool-result user message
7. **Pending Tasks** — explicitly pending work
8. **Current Work** — what was being worked on immediately before compact
9. **Optional Next Step** — with verbatim quotes

For re-compaction (when compact fires again after a previous compact), a smarter prompt summarizes only the RECENT portion, keeping the earlier summary intact.

### Multi-Compact Behavior

- Auto-compact can fire **multiple times** per session (observed: 9 times in one session)
- **No cooldown** between compacts
- Re-compaction is context-aware — only summarizes new content since last compact
- Pre-compact token counts cluster around 167K-176K (near default threshold)

---

## Environment Variables

| Variable | Type | Effect |
|----------|------|--------|
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | number (0-100) | Trigger auto-compact at N% of effective window. Can only trigger EARLIER than default, never later. |
| `DISABLE_AUTO_COMPACT` | boolean | Disable auto-compact entirely |
| `DISABLE_COMPACT` | boolean | Disable both auto and manual compact |
| `ENABLE_CLAUDE_CODE_SM_COMPACT` | boolean | Enable session memory compact |

### CLAUDE_AUTOCOMPACT_PCT_OVERRIDE Details

```javascript
// Exact logic from Claude CLI:
threshold = Math.floor(effectiveWindow * (pct / 100));
threshold = Math.min(threshold, defaultThreshold);  // Can only go LOWER
```

| Override % | Threshold (tokens) | When it fires |
|-----------|-------------------|---------------|
| 30% | 54,000 | Very early — ~27% of max context |
| 40% | 72,000 | Early — ~36% of max context |
| 50% | 90,000 | Medium — ~45% of max context |
| 60% | 108,000 | Medium — ~54% of max context |
| 70% | 126,000 | Late — ~63% of max context |
| 80% | 144,000 | Late — ~72% of max context |
| 90% | 162,000 | Near default — ~81% of max context |
| 100% | 167,000 | Same as default (capped) |

**Recommendation**: 50-60% gives good headroom. At 50%, auto-compact fires at ~90K tokens, leaving ~90K for the compressed summary + new work.

---

## Hook System

### UserPromptSubmit

**Input (stdin)**:
```json
{
  "session_id": "<uuid>",
  "transcript_path": "/path/to/session.jsonl",
  "cwd": "/current/dir",
  "permission_mode": "<mode>",
  "hook_event_name": "UserPromptSubmit",
  "prompt": "<user's prompt text>"
}
```

- **Exit 0**: stdout parsed as JSON or added as context
- **Exit 2**: blocks prompt, erases it
- **Other**: non-blocking error
- **No token count provided** — must parse JSONL yourself

### PreCompact

**Input (stdin)**:
```json
{
  "session_id": "<uuid>",
  "transcript_path": "/path/to/session.jsonl",
  "cwd": "/current/dir",
  "permission_mode": "<mode>",
  "hook_event_name": "PreCompact",
  "trigger": "auto",
  "custom_instructions": "<existing instructions or null>"
}
```

- **stdout**: Additional instructions appended to compact summary prompt
- **Cannot block compact** (exit code 2 does NOT work here)
- **Cannot replace compact result** — only adds instructions
- Fires BEFORE Claude generates the summary

---

## Strategy Options

### Strategy A: Enhanced Auto-Compact (simplest, zero crash risk)

**How it works:**
1. Set `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50` in the wrapper script
2. Register a `PreCompact` hook that outputs preservation instructions
3. Remove kill/resume logic entirely

**PreCompact hook output (example)**:
```
IMPORTANT: Preserve the following with HIGH detail:
- All file paths mentioned in the conversation
- All error messages and stack traces (verbatim)
- All code snippets with line numbers
- Architectural decisions and their rationale
- Variable names, function names, class names
- API endpoints, URLs, configuration values
- Database schemas, migration details

For each file discussed, include:
- Full path
- Key functions/classes modified
- What changes were made and why

Keep recent user messages verbatim (last 3-5 messages).
```

**Pros:**
- Zero crash risk (auto-compact operates in-memory)
- Battle-tested by Anthropic
- Multi-compact aware (re-compaction only summarizes new content)
- No kill, no resume, no wrapper complexity
- Works with all MCP tools

**Cons:**
- Claude generates the summary, not Gemini (may be less detailed)
- No per-chunk compression control
- Summary is one blob, not chunk-by-chunk
- Can't customize compression ratio per chunk

**Implementation effort**: ~1 hour

### Strategy B: Fake Compact Boundary + Gemini Summary (our control, medium risk)

**How it works:**
1. In UserPromptSubmit hook: detect context threshold exceeded
2. Run Gemini compression on fat chunks
3. Build a combined summary from all compressed chunks
4. **APPEND** to the JSONL (don't modify existing lines):
   - A `compact_boundary` marker message
   - A summary message with our Gemini-compressed content
5. Kill Claude, resume — Claude sees the boundary and only loads post-boundary messages

**The fake boundary message:**
```json
{
  "parentUuid": null,
  "logicalParentUuid": "<last-message-uuid>",
  "isSidechain": false,
  "type": "system",
  "subtype": "compact_boundary",
  "content": "Conversation compacted",
  "isMeta": false,
  "timestamp": "<ISO timestamp>",
  "uuid": "<random UUID>",
  "level": "info",
  "compactMetadata": {
    "trigger": "auto",
    "preTokens": <current token count>
  }
}
```

**The summary message:**
```json
{
  "parentUuid": "<boundary-uuid>",
  "type": "user",
  "message": {
    "role": "user",
    "content": "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<our Gemini summary>\n\nIf you need specific details from before compaction, read the full transcript at: <jsonl path>\nContinue the conversation from where it left off..."
  },
  "isVisibleInTranscriptOnly": true,
  "isCompactSummary": true,
  "uuid": "<random UUID>",
  "timestamp": "<ISO timestamp>"
}
```

**Why this might not crash**: After the compact boundary, there are no old MCP tool results to re-render. The TUI only renders messages after the boundary, which is just our clean summary + the user's saved prompt.

**Pros:**
- Full control over compression (Gemini per-chunk)
- Leverages Claude's own compact boundary mechanism
- Old messages are preserved in JSONL (recoverable)
- No in-place modification of messages

**Cons:**
- Still requires kill + resume (but crash risk is much lower)
- Must match Claude's exact boundary format (fragile if format changes)
- No recently-read file restoration (Claude does this automatically after its own compact)
- Wrapper script complexity remains

**Implementation effort**: ~3 hours

### Strategy C: Hybrid — PreCompact + Gemini Intelligence (best of both worlds)

**How it works:**
1. Set `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50` to trigger auto-compact early
2. Register a `PreCompact` hook that:
   a. Reads the JSONL transcript
   b. Identifies the most important content (using our existing chunk analysis)
   c. Calls Gemini to generate focused preservation instructions
   d. Outputs these instructions to stdout (becomes part of compact prompt)
3. Claude's auto-compact runs with our Gemini-enhanced instructions

**Example PreCompact hook flow:**
```
stdin → read transcript_path → analyze fat chunks →
  → ask Gemini: "What's most important to preserve from these chunks?" →
  → output preservation instructions to stdout →
  → Claude uses these as additional compact instructions
```

**Pros:**
- Zero crash risk (auto-compact is in-memory)
- Gemini intelligence guides what Claude preserves
- Best of both: Claude's summary structure + Gemini's analysis
- No kill, no resume
- Multi-compact aware

**Cons:**
- Adds latency to compact (Gemini API call in PreCompact hook)
- PreCompact hook timeout might be too short for Gemini
- Can't fully control the output — Claude still generates the summary
- Double API cost (Gemini + Claude for summary)

**Implementation effort**: ~2 hours

---

## Comparison Matrix

| Aspect | A: Enhanced Auto-Compact | B: Fake Boundary | C: Hybrid |
|--------|-------------------------|-------------------|-----------|
| Crash risk | None | Low | None |
| Kill Claude? | No | Yes | No |
| Resume needed? | No | Yes | No |
| Compression quality | Good (Claude) | Best (Gemini per-chunk) | Very good (Gemini-guided Claude) |
| Implementation complexity | Low | High | Medium |
| Maintenance burden | Low | High (format may change) | Medium |
| Works with MCP tools | Yes | Yes (after boundary) | Yes |
| Multi-compact support | Built-in | Manual | Built-in |
| Backup needed | No | Yes | No |
| User experience | Seamless | Brief interruption | Seamless |

---

## Recommended Implementation Plan

### Phase 1: Strategy A (immediate, this week)

1. Update `cclaude.sh` wrapper to set `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50`
2. Create `PreCompact` hook with static preservation instructions
3. Register the hook in `~/.claude/settings.json`
4. Remove kill/resume logic from `UserPromptSubmit` hook
5. Simplify `UserPromptSubmit` to monitoring-only (log context usage, warn user)
6. Test with real sessions

### Phase 2: Strategy C enhancement (next week)

1. Add Gemini intelligence to PreCompact hook
2. Analyze conversation to generate dynamic preservation instructions
3. Test with various conversation types
4. Measure summary quality vs vanilla auto-compact

### Phase 3: Strategy B as optional power mode (later)

1. Implement fake compact boundary approach
2. Add as `cbp compress --mode=boundary` option
3. For users who want maximum control over compression
4. Test extensively with various session types

---

## Token Count: What We Know in Each Hook

| Hook | Token count available? | How to get it |
|------|----------------------|---------------|
| UserPromptSubmit | No (not in stdin) | Parse JSONL, find last assistant message with `usage`, sum: `input_tokens + cache_creation + cache_read + output_tokens` |
| PreCompact | No (not in stdin) | Same as above, but at this point context is already above threshold |
| SessionStart | No | N/A (session just started) |

**Our existing approach** in `context-analyzer.ts` already does this correctly — extracts `usage` from the last assistant message.

---

## File Changes Required (Phase 1)

| File | Change |
|------|--------|
| `bin/cclaude.sh` | Add `export CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50` |
| `bin/cbp` | Update `install` to register PreCompact hook |
| `src/precompact-hook.ts` | NEW: PreCompact hook entry point |
| `bin/precompact-hook.js` | NEW: Entry point wrapper |
| `src/index.ts` | Simplify to monitoring-only (remove kill/compress) |
| `src/config.ts` | Add `autoCompactPercent` config option |
| `~/.claude/settings.json` | Add PreCompact hook registration |

---

## Migration from v2

For existing users:
1. `cbp install` — re-registers hooks (removes old UserPromptSubmit compressor, adds PreCompact)
2. Wrapper auto-updates (sets env var)
3. Old backups and logs remain accessible
4. `cbp restore` still works for old compressed sessions
5. Kill switch (`cbp disable`) still works — just removes the env var override
