#!/bin/bash
# Resume daemon — triggered by launchd when pending-prompt.txt appears.
# Finds the terminal tab where claude was running and resumes the session there.
# If cclaude.sh wrapper is active, it handles resume — daemon skips.

CONFIG_DIR="$HOME/.config/compact-by-parts"
PENDING="$CONFIG_DIR/pending-prompt.txt"
SESSION_FILE="$CONFIG_DIR/pending-session.txt"
TTY_FILE="$CONFIG_DIR/pending-tty.txt"
FLAGS_FILE="$CONFIG_DIR/pending-flags.txt"
CWD_FILE="$CONFIG_DIR/pending-cwd.txt"
WRAPPER_FILE="$CONFIG_DIR/pending-wrapper.txt"
DAEMON_LOG="$CONFIG_DIR/daemon.log"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$DAEMON_LOG"; }

log "========================================="
log "Daemon triggered — pending file detected"

# Check pending file exists
if [ ! -f "$PENDING" ]; then
  log "No pending file found (possible race), exiting"
  exit 0
fi

# If cclaude.sh wrapper is handling resume, skip
if [ -f "$WRAPPER_FILE" ]; then
  log "Wrapper (cclaude.sh) is active — skipping daemon resume"
  # Don't delete pending files — cclaude.sh will read them
  rm -f "$WRAPPER_FILE"
  exit 0
fi

# Small delay — let the hook finish writing all pending files
sleep 2

# Re-check: wrapper file might have appeared after initial check
if [ -f "$WRAPPER_FILE" ]; then
  log "Wrapper appeared during wait — skipping"
  rm -f "$WRAPPER_FILE"
  exit 0
fi

# Read saved state
PROMPT=$(cat "$PENDING")
SESSION=$(cat "$SESSION_FILE" 2>/dev/null || echo "")
TARGET_TTY=$(cat "$TTY_FILE" 2>/dev/null || echo "")
RESUME_CWD=$(cat "$CWD_FILE" 2>/dev/null || echo "")
FLAGS=""
if [ -f "$FLAGS_FILE" ]; then
  FLAGS=$(tr '\n' ' ' < "$FLAGS_FILE" | sed 's/ *$//')
fi

log "Session:  ${SESSION:-<none>}"
log "TTY:      ${TARGET_TTY:-<none>}"
log "CWD:      ${RESUME_CWD:-<none>}"
log "Flags:    ${FLAGS:-<none>}"
log "Prompt:   $(echo "$PROMPT" | head -1 | cut -c1-100)..."

# Clean up pending files immediately
rm -f "$PENDING" "$SESSION_FILE" "$TTY_FILE" "$FLAGS_FILE" "$CWD_FILE" "$WRAPPER_FILE"

if [ -z "$SESSION" ]; then
  log "ERROR: No session ID — cannot resume"
  exit 1
fi

# Build cd + resume command
CD_CMD=""
if [ -n "$RESUME_CWD" ]; then
  CD_CMD="cd '${RESUME_CWD}' && "
fi

RESUME_CMD="${CD_CMD}claude --resume '${SESSION}'"
[ -n "$FLAGS" ] && RESUME_CMD="$RESUME_CMD $FLAGS"

# Escape prompt for shell embedding (single quotes)
PROMPT_FOR_SHELL=$(printf '%s' "$PROMPT" | sed "s/'/'\\\\''/g")
RESUME_CMD="$RESUME_CMD -p '${PROMPT_FOR_SHELL}'"

# Build a visible status banner that shows in the terminal before claude starts
BANNER="echo ''; echo '  ↻ compact-by-parts: resuming session...'; echo '  Session: ${SESSION:0:8}...'; echo '  Prompt preserved ($(echo -n "$PROMPT" | wc -c | tr -d ' ') chars)'; echo ''"
FULL_CMD="${BANNER}; ${RESUME_CMD}"

log "Command:  $RESUME_CMD"

# --- Strategy: Target the original Terminal tab by TTY ---
if [ -n "$TARGET_TTY" ]; then
  log "Looking for tab: $TARGET_TTY"

  # Wait for the tab to become free (claude needs to fully exit)
  WAITED=0
  for i in $(seq 1 30); do
    TAB_STATE=$(osascript -e "
      tell application \"Terminal\"
        repeat with w in windows
          repeat with t in tabs of w
            if tty of t is \"$TARGET_TTY\" then
              return busy of t as string
            end if
          end repeat
        end repeat
        return \"not_found\"
      end tell
    " 2>/dev/null || echo "error")

    WAITED=$i

    if [ "$TAB_STATE" = "false" ]; then
      log "Tab is free (waited ${i}s)"
      break
    elif [ "$TAB_STATE" = "not_found" ]; then
      log "Tab $TARGET_TTY not found in Terminal.app"
      break
    elif [ "$TAB_STATE" = "error" ]; then
      log "AppleScript error checking tab state"
      break
    fi

    # Tab still busy — claude or shell still cleaning up
    sleep 1
  done

  if [ "$TAB_STATE" = "false" ]; then
    SEND_RESULT=$(osascript -e "
      tell application \"Terminal\"
        repeat with w in windows
          repeat with t in tabs of w
            if tty of t is \"$TARGET_TTY\" then
              do script \"$FULL_CMD\" in t
              set frontmost of w to true
              return \"ok\"
            end if
          end repeat
        end repeat
        return \"not_found\"
      end tell
    " 2>/dev/null || echo "error")

    if [ "$SEND_RESULT" = "ok" ]; then
      log "SUCCESS: Resumed in original tab ($TARGET_TTY, waited ${WAITED}s)"
      exit 0
    fi
    log "Failed to send to tab: $SEND_RESULT"
  else
    log "Tab not available (state: $TAB_STATE after ${WAITED}s)"
  fi
fi

# --- Fallback: open a new Terminal tab (only if original tab unavailable) ---
log "Fallback: opening new Terminal tab"

osascript -e "
  tell application \"Terminal\"
    activate
    do script \"$FULL_CMD; exit\"
  end tell
" 2>/dev/null

log "SUCCESS: Resumed in new Terminal tab (fallback)"
exit 0
