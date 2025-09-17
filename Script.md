#!/usr/bin/env bash
set -euo pipefail

# CONFIG
BASE_DIR='C:/copilot-hook-temp'    # fixed folder as requested
PORT=38120
TIMEOUT=30                          # seconds to wait for server response
MAX_BYTES=$((200*1024))             # skip staged file content larger than 200 KiB

# Ensure curl exists
if ! command -v curl >/dev/null 2>&1; then
  echo "❌ [HOOK] curl is required but not found in PATH."
  exit 1
fi

# Derive repo name
REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "$REPO_ROOT" ]; then
  echo "❌ [HOOK] Not inside a git repo."
  exit 1
fi
REPO_NAME=$(basename "$REPO_ROOT")

# Prepare repo folder inside base dir
REPO_DIR="${BASE_DIR}/${REPO_NAME}"
mkdir -p "$REPO_DIR"

context_file="${REPO_DIR}/copilot_context.txt"
trigger_file="${REPO_DIR}/copilot_trigger.txt"
response_file="${REPO_DIR}/copilot_response.txt"

# Build context from staged files
: > "$context_file"
echo "🔧 [HOOK] Building staged context for repo: $REPO_NAME"
FILES=$(git diff --cached --name-only --diff-filter=ACMRT)

if [ -z "$FILES" ]; then
  echo "📄 [HOOK] No staged files. Nothing to do."
  exit 0
fi

while IFS= read -r FILE; do
  [ -z "$FILE" ] && continue
  echo "📄 [HOOK] Staged file: $FILE"

  # Skip if file not in index (e.g. removed)
  if ! git ls-files --error-unmatch --stage -- "$FILE" >/dev/null 2>&1; then
    echo "⚠️  [HOOK] File not in index (skipping): $FILE"
    continue
  fi

  # Get staged content
  staged_content=$(git show ":$FILE" 2>/dev/null || true)

  echo "==== FILE: $FILE ====" >> "$context_file"
  echo "---- DIFF (cached) ----" >> "$context_file"
  git --no-pager diff --cached -- "$FILE" >> "$context_file" 2>/dev/null || true

  if [ -z "$staged_content" ]; then
    echo "---- STAGED CONTENT ----" >> "$context_file"
    echo "(binary or empty - staged content unavailable)" >> "$context_file"
  else
    byte_count=$(printf '%s' "$staged_content" | wc -c)
    if [ "$byte_count" -gt "$MAX_BYTES" ]; then
      echo "---- STAGED CONTENT ----" >> "$context_file"
      echo "(skipped large file, size=${byte_count} bytes)" >> "$context_file"
    else
      echo "---- STAGED CONTENT ----" >> "$context_file"
      printf '%s\n' "$staged_content" >> "$context_file"
    fi
  fi
  echo "" >> "$context_file"
done <<< "$FILES"

echo "✅ [HOOK] Context file written to: $context_file"

# Touch trigger file (optional, helpful for watchers)
echo "$(date --iso-8601=seconds 2>/dev/null || date) - trigger" > "$trigger_file"

# POST to local extension server
if ! nc -z 127.0.0.1 $PORT >/dev/null 2>&1; then
  echo "⚠️  [HOOK] Local extension server not reachable at http://127.0.0.1:${PORT}."
  echo "       Make sure the VS Code extension is running and listening on port ${PORT}."
  echo "       Fallback: you can open $context_file in your editor and run Copilot Chat manually."
  # If you want to abort commit when extension not running, uncomment next line:
  # exit 1
  # For now continue but warn
fi

echo "🚀 [HOOK] Sending context to local extension at http://127.0.0.1:${PORT}/analyze..."

HTTP_RESPONSE=$(curl -sS -m ${TIMEOUT} -X POST "http://127.0.0.1:${PORT}/analyze" \
  -H "Content-Type: application/json" \
  --data-binary @"$context_file" || true)

if [ -z "$HTTP_RESPONSE" ]; then
  echo "⏰ [HOOK] No response or timeout from extension server (waited ${TIMEOUT}s). Commit aborted."
  exit 1
fi

# Save response to response_file
echo "$HTTP_RESPONSE" > "$response_file"
echo "✅ [HOOK] Server response saved to: $response_file"
echo "---- START RESPONSE ----"
cat "$response_file"
echo "---- END RESPONSE ----"

# If extension returned JSON with {"proceed":true} you can use it to decide.
# We'll try to parse a simple "proceed" token, but keep fallback to user prompt.
PROCEED=false
if echo "$HTTP_RESPONSE" | grep -q '"proceed":true' >/dev/null 2>&1; then
  PROCEED=true
fi

# Ask human to proceed (always ask)
read -r -p "✅ [HOOK] Proceed with commit? (y/n): " choice
if [ "$choice" != "y" ] && [ "$choice" != "Y" ]; then
  echo "❌ [HOOK] Commit aborted by user."
  exit 1
fi

echo "✔️  [HOOK] Commit will proceed."
exit 0
