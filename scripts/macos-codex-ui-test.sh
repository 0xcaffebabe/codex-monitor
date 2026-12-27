#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SOURCE="$SCRIPT_DIR/macos-codex-ui-test.swift"
BINARY="${TMPDIR:-/tmp}/codex-monitor-macos-ui-test-$(id -u)"

if [ "${1:-}" = "--rebuild" ]; then
  shift
  rm -f "$BINARY"
fi

if [ ! -x "$BINARY" ] || [ "$SOURCE" -nt "$BINARY" ]; then
  command -v swiftc >/dev/null 2>&1 || {
    echo 'swiftc is required on macOS.' >&2
    exit 1
  }
  swiftc "$SOURCE" -o "$BINARY"
fi

exec "$BINARY" "$@"
