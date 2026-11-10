#!/bin/sh
# Installs the Chat Marks manager (marks-coo) skill on demand. It is local and manual on purpose:
# the skill lives in docs/manager-skill/ and is never loaded automatically from the repository.
set -eu
SOURCE="$(cd "$(dirname "$0")/.." && pwd)/docs/manager-skill/marks-coo"
TARGET="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}/marks-coo"
case "${1:-}" in
  install)
    mkdir -p "$(dirname "$TARGET")"
    rm -rf "$TARGET"
    cp -R "$SOURCE" "$TARGET"
    echo "Installed marks-coo skill at $TARGET"
    env_file="${MARKS_MANAGER_ENV:-$HOME/.local/state/chat-marks-handoff/manager-paths.env}"
    [ -f "$env_file" ] || echo "Create $env_file from $SOURCE/references/manager-paths.env.example"
    ;;
  uninstall)
    rm -rf "$TARGET"
    echo "Removed $TARGET"
    ;;
  status)
    if [ ! -d "$TARGET" ]; then echo "not installed"; exit 0; fi
    if diff -rq "$SOURCE" "$TARGET" >/dev/null; then echo "installed, up to date"; else echo "installed, differs from repository"; fi
    ;;
  *)
    echo "usage: $0 install|uninstall|status" >&2
    exit 2
    ;;
esac
