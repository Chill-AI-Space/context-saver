#!/bin/bash
# Wrapper for claude that re-launches with saved prompt after context compression.
# Usage: cclaude [args...]  (or alias claude=cclaude)

CONFIG_DIR="$HOME/.config/compact-by-parts"
PENDING="$CONFIG_DIR/pending-prompt.txt"
SESSION_FILE="$CONFIG_DIR/pending-session.txt"
FLAGS_FILE="$CONFIG_DIR/pending-flags.txt"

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
    rm -f "$PENDING" "$SESSION_FILE"

    # Read saved flags
    SAVED_FLAGS=()
    if [ -f "$FLAGS_FILE" ]; then
      while IFS= read -r flag; do
        [ -n "$flag" ] && SAVED_FLAGS+=("$flag")
      done < "$FLAGS_FILE"
    fi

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
