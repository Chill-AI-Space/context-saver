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
  # If compression saved a new prompt, loop
  if [ -f "$PENDING" ]; then
    continue
  fi

  # ── Auto-restore from snapshot after context overload ──
  SNAPSHOT_DIR="$CONFIG_DIR/snapshots"
  LATEST="$SNAPSHOT_DIR/latest.json"

  if [ -f "$LATEST" ]; then
    # Parse latest snapshot info
    SNAP_SESSION=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$LATEST','utf-8')).sessionId)" 2>/dev/null)
    SNAP_PATH=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$LATEST','utf-8')).snapshotPath)" 2>/dev/null)
    SNAP_JSONL=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$LATEST','utf-8')).jsonlPath)" 2>/dev/null)
    SNAP_TS=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$LATEST','utf-8')).timestamp)" 2>/dev/null)
    NOW_TS=$(node -e "console.log(Date.now())" 2>/dev/null)

    # Only restore if snapshot is recent (< 10 min) and session JSONL grew beyond snapshot
    if [ -n "$SNAP_SESSION" ] && [ -f "$SNAP_PATH" ] && [ -f "$SNAP_JSONL" ]; then
      AGE_MS=$(( NOW_TS - SNAP_TS ))
      SNAP_SIZE=$(stat -f%z "$SNAP_PATH" 2>/dev/null || stat -c%s "$SNAP_PATH" 2>/dev/null)
      JSONL_SIZE=$(stat -f%z "$SNAP_JSONL" 2>/dev/null || stat -c%s "$SNAP_JSONL" 2>/dev/null)

      # Overload signal: JSONL grew >100KB beyond snapshot, snapshot < 10 min old
      if [ "$AGE_MS" -lt 600000 ] && [ "$JSONL_SIZE" -gt $(( SNAP_SIZE + 100000 )) ]; then
        echo ""
        echo "  ⚡ artifacts-mcp: context overload detected"
        echo "  Session ${SNAP_SESSION:0:8}... crashed at $(( JSONL_SIZE / 1024 ))KB"
        echo "  Restoring from snapshot ($(( SNAP_SIZE / 1024 ))KB)..."
        echo ""

        # Replace crashed JSONL with snapshot
        cp "$SNAP_PATH" "$SNAP_JSONL"
        rm -f "$LATEST"

        # Read saved flags
        SAVED_FLAGS=()
        if [ -f "$FLAGS_FILE" ]; then
          while IFS= read -r flag; do
            [ -n "$flag" ] && SAVED_FLAGS+=("$flag")
          done < "$FLAGS_FILE"
        fi

        RESTORE_PROMPT="[Session restored from artifacts-mcp snapshot. Some recent context may be lost — call get_session_summary to recover artifacts.]"
        env -u CLAUDECODE claude --resume "$SNAP_SESSION" "${SAVED_FLAGS[@]}" -p "$RESTORE_PROMPT"
        continue
      fi
    fi

    # Snapshot not needed for restore — clean up
    rm -f "$LATEST"
  fi

  break
done

rm -f "$FLAGS_FILE"
