#!/bin/bash
# Wrapper for claude that re-launches with saved prompt after context compression.
# Usage: cclaude [args...]  (or alias claude=cclaude)

CONFIG_DIR="$HOME/.config/artifacts-mcp"
PENDING="$CONFIG_DIR/pending-prompt.txt"
SESSION_FILE="$CONFIG_DIR/pending-session.txt"
FLAGS_FILE="$CONFIG_DIR/pending-flags.txt"
CWD_FILE="$CONFIG_DIR/pending-cwd.txt"
WRAPPER_FILE="$CONFIG_DIR/pending-wrapper.txt"

# Tell the hook we're running through the wrapper
export ARTIFACTS_MCP_WRAPPER=1
# Enable debug logging for artifact extraction
export ARTIFACTS_MCP_DEBUG=1

# Trigger auto-compact earlier (50% of effective window ≈ 90K tokens)
# This is configurable via ~/.config/artifacts-mcp/config.json (autoCompactPercent)
if [ -f "$CONFIG_DIR/config.json" ]; then
  PCT=$(node -e "try{const c=JSON.parse(require('fs').readFileSync('$CONFIG_DIR/config.json','utf-8'));console.log(c.autoCompactPercent||50)}catch{console.log(50)}" 2>/dev/null)
else
  PCT=50
fi
export CLAUDE_AUTOCOMPACT_PCT_OVERRIDE="${CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:-$PCT}"

# Extract persistent flags from original args (e.g. --dangerously-skip-permissions)
PERSIST_FLAGS=()
for arg in "$@"; do
  case "$arg" in
    --dangerously-skip-permissions|--verbose|--debug)
      PERSIST_FLAGS+=("$arg")
      ;;
  esac
done

# Save flags for use after restart
if [ ${#PERSIST_FLAGS[@]} -gt 0 ]; then
  printf '%s\n' "${PERSIST_FLAGS[@]}" > "$FLAGS_FILE"
else
  rm -f "$FLAGS_FILE"
fi

while true; do
  if [ -f "$PENDING" ]; then
    PROMPT=$(cat "$PENDING")
    SESSION=$(cat "$SESSION_FILE" 2>/dev/null)
    RESUME_CWD=$(cat "$CWD_FILE" 2>/dev/null)
    rm -f "$PENDING" "$SESSION_FILE" "$CWD_FILE" "$WRAPPER_FILE"

    # Read saved flags
    SAVED_FLAGS=()
    if [ -f "$FLAGS_FILE" ]; then
      while IFS= read -r flag; do
        [ -n "$flag" ] && SAVED_FLAGS+=("$flag")
      done < "$FLAGS_FILE"
    fi

    # cd to the original project directory (--resume is project-scoped)
    if [ -n "$RESUME_CWD" ] && [ -d "$RESUME_CWD" ]; then
      cd "$RESUME_CWD"
    fi

    echo ""
    echo "  ↻ artifacts-mcp: resuming session..."
    echo "  Session: ${SESSION:0:8}..."
    echo "  Prompt preserved ($(echo -n "$PROMPT" | wc -c | tr -d ' ') chars)"
    echo ""

    if [ -n "$SESSION" ]; then
      env -u CLAUDECODE claude --resume "$SESSION" "${SAVED_FLAGS[@]}" -p "$PROMPT"
    else
      env -u CLAUDECODE claude --continue "${SAVED_FLAGS[@]}" -p "$PROMPT"
    fi
  else
    env -u CLAUDECODE claude "$@"
  fi
  # If compression saved a new prompt, loop; otherwise exit
  [ ! -f "$PENDING" ] && break
done

rm -f "$FLAGS_FILE"
