#!/bin/bash
set -euo pipefail

# Test: Can we create a session, modify its JSONL, and resume?
# This isolates the exact point of failure in our compress→kill→resume flow.

CYAN='\033[0;36m'; GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[0;33m'; NC='\033[0m'; BOLD='\033[1m'
info()  { echo -e "${CYAN}[test]${NC} $1"; }
ok()    { echo -e "${GREEN}  ✓${NC} $1"; }
fail()  { echo -e "${RED}  ✗${NC} $1"; }
warn()  { echo -e "${YELLOW}  !${NC} $1"; }

WORK_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$WORK_DIR"

echo ""
echo -e "${BOLD}=== compact-by-parts: Resume Test ===${NC}"
echo ""

# ─────────────────────────────────────────────
# Step 1: Create a fresh session
# ─────────────────────────────────────────────
info "Step 1: Creating a fresh Claude session..."

STEP1_OUT=$(env -u CLAUDECODE claude -p "Reply with exactly one word: PINEAPPLE" \
  --output-format json --dangerously-skip-permissions 2>/dev/null || true)

SESSION_ID=$(echo "$STEP1_OUT" | node -e "
  let d=''; process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{ try { console.log(JSON.parse(d).session_id||''); } catch { console.log(''); } });
" 2>/dev/null || true)

if [ -z "$SESSION_ID" ]; then
  # Fallback: find most recent JSONL
  PROJECT_DIR_NAME=$(echo "$WORK_DIR" | sed 's|/|-|g')
  SESSIONS_DIR="$HOME/.claude/projects/$PROJECT_DIR_NAME"
  if [ -d "$SESSIONS_DIR" ]; then
    FOUND_FILE=$(ls -t "$SESSIONS_DIR"/*.jsonl 2>/dev/null | head -1 || true)
    [ -n "$FOUND_FILE" ] && SESSION_ID=$(basename "$FOUND_FILE" .jsonl)
  fi
fi

if [ -z "$SESSION_ID" ]; then
  fail "Could not get session ID"
  exit 1
fi

ok "Session: $SESSION_ID"

PROJECT_DIR_NAME=$(echo "$WORK_DIR" | sed 's|/|-|g')
JSONL="$HOME/.claude/projects/$PROJECT_DIR_NAME/$SESSION_ID.jsonl"

if [ ! -f "$JSONL" ]; then
  fail "JSONL not found: $JSONL"
  exit 1
fi

ORIG_SIZE=$(wc -c < "$JSONL" | tr -d ' ')
ORIG_LINES=$(wc -l < "$JSONL" | tr -d ' ')
ok "JSONL: $ORIG_SIZE bytes, $ORIG_LINES lines"

# ─────────────────────────────────────────────
# Step 2: Resume unmodified (baseline)
# ─────────────────────────────────────────────
info "Step 2: Resume UNMODIFIED session (baseline test)..."

STEP2_OUT=$(env -u CLAUDECODE claude --resume "$SESSION_ID" \
  -p "What was the word I asked you to say? Reply with just that word." \
  --output-format text --dangerously-skip-permissions 2>/dev/null || true)

if echo "$STEP2_OUT" | grep -qi "PINEAPPLE"; then
  ok "Baseline resume works! Got PINEAPPLE back."
else
  fail "Baseline resume FAILED. Response: $(echo "$STEP2_OUT" | head -3)"
  echo ""
  warn "If this fails, --resume is broken regardless of compression."
  warn "Check: are you running from the correct directory?"
  exit 1
fi

# ─────────────────────────────────────────────
# Step 3: Modify JSONL (simulate compression)
# ─────────────────────────────────────────────
info "Step 3: Modifying JSONL (simulating compression)..."

# Backup
cp "$JSONL" "${JSONL}.test-backup"

# Find the longest assistant message and shorten its content
node -e "
const fs = require('fs');
const lines = fs.readFileSync('$JSONL', 'utf-8').trim().split('\n');
let maxLen = 0, maxIdx = -1;

for (let i = 0; i < lines.length; i++) {
  try {
    const obj = JSON.parse(lines[i]);
    if (obj.type === 'assistant' && obj.message?.content) {
      const content = typeof obj.message.content === 'string'
        ? obj.message.content
        : JSON.stringify(obj.message.content);
      if (content.length > maxLen) { maxLen = content.length; maxIdx = i; }
    }
  } catch {}
}

if (maxIdx >= 0) {
  const obj = JSON.parse(lines[maxIdx]);
  const orig = typeof obj.message.content === 'string'
    ? obj.message.content
    : obj.message.content.map(b => b.text || '').join('');
  const compressed = '[compressed] ' + orig.slice(0, Math.floor(orig.length / 2));
  // Preserve content type: array stays array, string stays string
  if (Array.isArray(obj.message.content)) {
    obj.message.content = [{ type: 'text', text: compressed }];
  } else {
    obj.message.content = compressed;
  }
  lines[maxIdx] = JSON.stringify(obj);
  console.log('Modified line ' + maxIdx + ': ' + maxLen + ' → ' + compressed.length + ' chars');
}

// Atomic write
const tmp = '$JSONL' + '.tmp';
fs.writeFileSync(tmp, lines.join('\n') + '\n');
fs.renameSync(tmp, '$JSONL');
console.log('JSONL updated');
" 2>&1

MOD_SIZE=$(wc -c < "$JSONL" | tr -d ' ')
ok "JSONL modified: $ORIG_SIZE → $MOD_SIZE bytes"

# ─────────────────────────────────────────────
# Step 4: Resume MODIFIED session
# ─────────────────────────────────────────────
info "Step 4: Resume MODIFIED session (the critical test)..."

STEP4_OUT=$(env -u CLAUDECODE claude --resume "$SESSION_ID" \
  -p "What was the word I asked you to say? Reply with just that word." \
  --output-format text --dangerously-skip-permissions 2>/dev/null || true)

if echo "$STEP4_OUT" | grep -qi "PINEAPPLE"; then
  ok "Modified resume works! Got PINEAPPLE back."
  MODIFIED_RESUME="pass"
else
  fail "Modified resume FAILED. Response: $(echo "$STEP4_OUT" | head -5)"
  MODIFIED_RESUME="fail"
fi

# ─────────────────────────────────────────────
# Step 5: Test resume from WRONG directory
# ─────────────────────────────────────────────
info "Step 5: Resume from HOME directory (testing CWD sensitivity)..."

STEP5_OUT=$(cd "$HOME" && env -u CLAUDECODE claude --resume "$SESSION_ID" \
  -p "What was the word I asked you to say? Reply with just that word." \
  --output-format text --dangerously-skip-permissions 2>/dev/null || true)

if echo "$STEP5_OUT" | grep -qi "PINEAPPLE"; then
  ok "Resume from HOME works — session lookup is global."
  CWD_MATTERS="no"
elif echo "$STEP5_OUT" | grep -qi "No conversation found"; then
  fail "Resume from HOME fails — 'No conversation found'. CWD MATTERS!"
  CWD_MATTERS="yes"
else
  warn "Resume from HOME: unexpected response: $(echo "$STEP5_OUT" | head -3)"
  CWD_MATTERS="unclear"
fi

# ─────────────────────────────────────────────
# Step 6: Test resume after SIGTERM (simulate hook kill)
# ─────────────────────────────────────────────
info "Step 6: Resume after SIGTERM (simulating hook kill)..."

# Start claude in background, then kill it
env -u CLAUDECODE claude --resume "$SESSION_ID" \
  --dangerously-skip-permissions -p "Say WATERMELON" \
  --output-format text > /tmp/cbp-step6.txt 2>/dev/null &
CLAUDE_PID=$!

# Let it start up
sleep 3

# Kill it
if kill -0 "$CLAUDE_PID" 2>/dev/null; then
  kill -TERM "$CLAUDE_PID" 2>/dev/null
  wait "$CLAUDE_PID" 2>/dev/null || true
  ok "Claude killed (PID $CLAUDE_PID)"
else
  warn "Claude already exited on its own"
fi

sleep 1

# Now try to resume again
STEP6_OUT=$(env -u CLAUDECODE claude --resume "$SESSION_ID" \
  -p "What fruit words have I mentioned? Just list them." \
  --output-format text --dangerously-skip-permissions 2>/dev/null || true)

if echo "$STEP6_OUT" | grep -qi "PINEAPPLE\|pineapple"; then
  ok "Resume after SIGTERM works!"
  SIGTERM_RESUME="pass"
else
  fail "Resume after SIGTERM FAILED. Response: $(echo "$STEP6_OUT" | head -5)"
  SIGTERM_RESUME="fail"
fi

# ─────────────────────────────────────────────
# Cleanup
# ─────────────────────────────────────────────
# Restore original JSONL
if [ -f "${JSONL}.test-backup" ]; then
  mv "${JSONL}.test-backup" "$JSONL"
fi

# ─────────────────────────────────────────────
# Summary
# ─────────────────────────────────────────────
echo ""
echo -e "${BOLD}=== RESULTS ===${NC}"
echo ""
echo "  Session ID:             $SESSION_ID"
echo "  Baseline resume:        ✓ pass"
echo "  Modified JSONL resume:  $([ "$MODIFIED_RESUME" = "pass" ] && echo "✓ pass" || echo "✗ FAIL")"
echo "  CWD matters for resume: $CWD_MATTERS"
echo "  Resume after SIGTERM:   $([ "$SIGTERM_RESUME" = "pass" ] && echo "✓ pass" || echo "✗ FAIL")"
echo ""

if [ "$MODIFIED_RESUME" = "fail" ]; then
  echo -e "${RED}CRITICAL: Resume fails after JSONL modification.${NC}"
  echo "  The compression itself breaks --resume."
fi
if [ "$CWD_MATTERS" = "yes" ]; then
  echo -e "${YELLOW}IMPORTANT: --resume is CWD-scoped. Must cd to project dir first.${NC}"
fi
if [ "$SIGTERM_RESUME" = "fail" ]; then
  echo -e "${RED}CRITICAL: Resume fails after SIGTERM. Claude doesn't save state properly when killed.${NC}"
fi
if [ "$MODIFIED_RESUME" = "pass" ] && [ "$SIGTERM_RESUME" = "pass" ]; then
  echo -e "${GREEN}All critical tests passed! Compress→kill→resume flow should work.${NC}"
fi
echo ""
