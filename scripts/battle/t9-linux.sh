#!/usr/bin/env bash
# Run the T9 rehearsal on Linux under user-local Node 22 and Node 24.
#   scripts/battle/t9-linux.sh <path-to-tarball>
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$HOME/.local/t9" && cd "$HOME/.local/t9"
for major in 22 24; do
  v=$(curl -s https://nodejs.org/dist/index.json | grep -o "\"version\":\"v$major\.[0-9.]*\"" | head -1 | cut -d'"' -f4)
  [ -d "node-$v-linux-x64" ] || curl -sL "https://nodejs.org/dist/$v/node-$v-linux-x64.tar.xz" | tar xJ
  echo "== $v"
  bash "$HERE/t9-rehearse.sh" "$1" "$HOME/.local/t9/node-$v-linux-x64/bin" || true
done
