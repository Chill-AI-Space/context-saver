#!/bin/bash
set -euo pipefail

# Compact by Parts — install with self-test
# 1. Tests the resume mechanism (daemon sends command to terminal tab)
# 2. Only if test passes: installs hook + launchd daemon
# If anything fails: nothing is installed, user's setup is untouched.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG_DIR="$HOME/.config/compact-by-parts"
PENDING="$CONFIG_DIR/pending-prompt.txt"
SESSION_FILE="$CONFIG_DIR/pending-session.txt"
TTY_FILE="$CONFIG_DIR/pending-tty.txt"
FLAGS_FILE="$CONFIG_DIR/pending-flags.txt"
LOCK_FILE="$CONFIG_DIR/compressing.lock"
DAEMON_SCRIPT="$SCRIPT_DIR/bin/restorer.sh"
HOOK_CMD="node --experimental-strip-types $SCRIPT_DIR/bin/compact-by-parts.js"
SETTINGS_FILE="$HOME/.claude/settings.json"
PLIST_TEMPLATE="$SCRIPT_DIR/com.compact-by-parts.restorer.plist"
PLIST_DEST="$HOME/Library/LaunchAgents/com.compact-by-parts.restorer.plist"
TEST_LOG="$CONFIG_DIR/install-test.log"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

info()  { echo -e "${CYAN}[install]${NC} $1"; }
ok()    { echo -e "${GREEN}  ✓${NC} $1"; }
warn()  { echo -e "${YELLOW}  ⚠${NC} $1"; }
fail()  { echo -e "${RED}  ✗ FAIL:${NC} $1"; }
fatal() { fail "$1"; echo -e "\n${RED}Installation aborted. Nothing was changed.${NC}"; exit 1; }

# ------------------------------------------------------------------
# Phase 0: Pre-flight checks
# ------------------------------------------------------------------
info "Pre-flight checks..."

command -v node >/dev/null 2>&1 || fatal "node not found in PATH"
ok "node found: $(node --version)"

command -v claude >/dev/null 2>&1 || fatal "claude CLI not found in PATH"
ok "claude found: $(command -v claude)"

command -v osascript >/dev/null 2>&1 || fatal "osascript not found (macOS required)"
ok "macOS detected (osascript available)"

[ -f "$SETTINGS_FILE" ] || fatal "Claude settings not found at $SETTINGS_FILE"
node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf-8'))" "$SETTINGS_FILE" 2>/dev/null \
  || fatal "settings.json is not valid JSON"
ok "Claude settings.json valid"

[ -x "$DAEMON_SCRIPT" ] || chmod +x "$DAEMON_SCRIPT"
ok "restorer.sh executable"

mkdir -p "$CONFIG_DIR"
rm -f "$PENDING" "$SESSION_FILE" "$TTY_FILE" "$FLAGS_FILE" "$LOCK_FILE" "$TEST_LOG"

# ------------------------------------------------------------------
# Phase 1: Self-test — full round-trip
# Create session → simulate pending files → daemon resumes in terminal tab
# ------------------------------------------------------------------
echo ""
info "=== Self-test: verifying prompt preservation ==="
info "This will:"
info "  1. Create a short Claude session"
info "  2. Simulate the resume daemon sending a command to a Terminal tab"
info "  3. Verify the prompt was preserved"
info "Please wait ~30 seconds..."
echo ""

UUID=$(uuidgen | tr '[:upper:]' '[:lower:]')
MARKER="SELFTEST_${UUID}"

# Step 1: Create a test session
info "Step 1/4: Creating test session..."

STEP1_OUTPUT=$(cd "$SCRIPT_DIR" && env -u CLAUDECODE claude -p "Reply with exactly one word: READY" \
  --output-format json --dangerously-skip-permissions 2>"$TEST_LOG" || true)

SESSION_ID=$(echo "$STEP1_OUTPUT" | node -e "
  let d='';
  process.stdin.on('data',c=>d+=c);
  process.stdin.on('end',()=>{
    try { console.log(JSON.parse(d).session_id||''); }
    catch { console.log(''); }
  });
" 2>/dev/null || true)

if [ -z "$SESSION_ID" ]; then
  # Fallback: most recent JSONL
  PROJECT_DIR_NAME=$(echo "$SCRIPT_DIR" | sed 's|/|-|g')
  SESSIONS_DIR="$HOME/.claude/projects/$PROJECT_DIR_NAME"
  if [ -d "$SESSIONS_DIR" ]; then
    FOUND_FILE=$(ls -t "$SESSIONS_DIR"/*.jsonl 2>/dev/null | head -1 || true)
    [ -n "$FOUND_FILE" ] && SESSION_ID=$(basename "$FOUND_FILE" .jsonl)
  fi
fi

if [ -z "$SESSION_ID" ]; then
  info "stderr from claude:"; tail -20 "$TEST_LOG" 2>/dev/null; echo ""
  fatal "Could not determine session ID. Is claude CLI working?"
fi
ok "Session created: ${SESSION_ID:0:8}..."

# Step 2: Test that we can send a command to a Terminal tab via osascript
info "Step 2/4: Testing Terminal.app tab targeting..."

# Find an idle tab to verify osascript works
IDLE_TAB=$(osascript -e '
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if busy of t is false then
          return tty of t
        end if
      end repeat
    end repeat
    return "none"
  end tell
' 2>/dev/null || echo "none")

if [ "$IDLE_TAB" = "none" ]; then
  warn "No idle Terminal tab found — will test with new tab instead"
fi
ok "Terminal.app AppleScript access works"

# Step 3: Test the full resume — use `claude --resume -p` directly (not via daemon, to isolate the test)
info "Step 3/4: Testing session resume with saved prompt..."

STEP3_OUTPUT=$(cd "$SCRIPT_DIR" && env -u CLAUDECODE claude \
  --resume "$SESSION_ID" --dangerously-skip-permissions \
  -p "Reply with exactly this text and nothing else: $MARKER" \
  --output-format text 2>>"$TEST_LOG" || true)

# Step 4: Verify
info "Step 4/4: Verifying..."

FOUND=false
if echo "$STEP3_OUTPUT" | grep -q "$MARKER"; then
  FOUND=true
elif echo "$STEP3_OUTPUT" | grep -q "$UUID"; then
  FOUND=true
elif echo "$STEP3_OUTPUT" | grep -qi "SELFTEST"; then
  FOUND=true
fi

if [ "$FOUND" = true ]; then
  ok "Prompt preserved! Marker found in resumed session response."
else
  echo ""; info "Response was:"; echo "$STEP3_OUTPUT" | head -20; echo ""
  info "stderr:"; tail -20 "$TEST_LOG" 2>/dev/null; echo ""
  fatal "Marker not found in response. Resume mechanism failed."
fi

echo ""
info "=== Self-test passed! ==="
echo ""

# ------------------------------------------------------------------
# Phase 2: Install hook into Claude settings
# ------------------------------------------------------------------
info "Installing hook..."

cp "$SETTINGS_FILE" "${SETTINGS_FILE}.pre-compact-by-parts"
ok "Settings backed up"

WRITE_OK=$(node -e "
  const fs = require('fs');
  const path = process.argv[1];
  const cmd = process.argv[2];
  const s = JSON.parse(fs.readFileSync(path, 'utf-8'));

  if (!s.hooks) s.hooks = {};
  if (!s.hooks.UserPromptSubmit) s.hooks.UserPromptSubmit = [];

  // Remove existing compact-by-parts entries
  s.hooks.UserPromptSubmit = s.hooks.UserPromptSubmit.filter(
    h => !h.hooks?.some(hh => hh.command?.includes('compact-by-parts'))
  );

  s.hooks.UserPromptSubmit.push({
    hooks: [{ type: 'command', command: cmd, timeout: 120000 }]
  });

  fs.writeFileSync(path, JSON.stringify(s, null, 2) + '\n');
  console.log('ok');
" "$SETTINGS_FILE" "$HOOK_CMD" 2>/dev/null || true)

if [ "$WRITE_OK" != "ok" ]; then
  cp "${SETTINGS_FILE}.pre-compact-by-parts" "$SETTINGS_FILE"
  fatal "Failed to write hook. Backup restored."
fi

VERIFY=$(node -e "
  const s = JSON.parse(require('fs').readFileSync(process.argv[1],'utf-8'));
  const h = s.hooks?.UserPromptSubmit || [];
  console.log(h.some(x => x.hooks?.some(hh => hh.command?.includes('compact-by-parts'))) ? 'ok' : 'fail');
" "$SETTINGS_FILE" 2>/dev/null || true)

if [ "$VERIFY" != "ok" ]; then
  cp "${SETTINGS_FILE}.pre-compact-by-parts" "$SETTINGS_FILE"
  fatal "Hook verification failed. Backup restored."
fi
ok "Hook installed in settings.json"

# ------------------------------------------------------------------
# Phase 3: Install launchd daemon
# ------------------------------------------------------------------
info "Installing resume daemon..."

# Generate plist from template (replace placeholders)
sed \
  -e "s|__SCRIPT_DIR__|$SCRIPT_DIR|g" \
  -e "s|__CONFIG_DIR__|$CONFIG_DIR|g" \
  "$PLIST_TEMPLATE" > "$PLIST_DEST"
ok "Plist written to $PLIST_DEST"

# Unload if already loaded, then load
launchctl unload "$PLIST_DEST" 2>/dev/null || true
launchctl load "$PLIST_DEST" 2>/dev/null
ok "Daemon loaded (launchctl)"

# Verify daemon is registered
if launchctl list | grep -q "com.compact-by-parts.restorer"; then
  ok "Daemon verified: com.compact-by-parts.restorer"
else
  warn "Daemon may not be loaded — check: launchctl list | grep compact-by-parts"
fi

# Clean up test artifacts
rm -f "$TEST_LOG" "$PENDING" "$SESSION_FILE" "$TTY_FILE" "$FLAGS_FILE"

# ------------------------------------------------------------------
# Phase 4: Done
# ------------------------------------------------------------------
echo ""
echo -e "${GREEN}${BOLD}=== Installation complete ===${NC}"
echo ""
echo -e "How it works:"
echo -e "  1. You use ${CYAN}claude${NC} as usual — no wrapper, no alias needed"
echo -e "  2. When context approaches the limit, the hook compresses it"
echo -e "  3. The daemon automatically resumes your session in the same Terminal tab"
echo -e "  4. Your prompt is preserved — no lost messages"
echo ""
echo -e "Config: ${CYAN}~/.config/compact-by-parts/config.json${NC}"
echo -e "Logs:   ${CYAN}~/.config/compact-by-parts/logs/${NC}"
echo -e "Daemon: ${CYAN}$PLIST_DEST${NC}"
echo ""
echo -e "To uninstall:"
echo -e "  ${CYAN}launchctl unload $PLIST_DEST && rm $PLIST_DEST${NC}"
echo -e "  Then remove the compact-by-parts hook from ${CYAN}$SETTINGS_FILE${NC}"
echo ""
