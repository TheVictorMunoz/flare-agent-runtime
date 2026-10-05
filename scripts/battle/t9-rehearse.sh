#!/usr/bin/env bash
# Battle test T9: install the packed tarball as a brand-new consumer would and
# follow README.md from the top, with nothing cached.
#
#   scripts/battle/t9-rehearse.sh <path-to-tarball> [node-bin-dir]
#
# Uses a fresh project directory and a fresh npm cache every run. Read-only:
# the README's first call is a live FTSO read on Coston2, and nothing signs.
set -u
TARBALL="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
if [ -n "${2:-}" ]; then export PATH="$2:$PATH"; fi

WORK="$(mktemp -d)"
export npm_config_cache="$WORK/.npm-cache"
cd "$WORK" || exit 2
pass=0; fail=0
step() { # name, command...
  local name="$1"; shift
  if out="$("$@" 2>&1)"; then
    pass=$((pass+1)); echo "PASS $name"
  else
    fail=$((fail+1)); echo "FAIL $name"; echo "$out" | tail -8 | sed 's/^/     /'
  fi
}

echo "node $(node --version), npm $(npm --version), $(uname -s)"
step "npm init" npm init -y
step "install tarball, no scripts" npm install "$TARBALL" --ignore-scripts --no-audit --no-fund
step "ESM import exposes the API" node -e "import('flare-agent-runtime').then(m => { const n = Object.keys(m).length; console.log(n); if (n < 50) process.exit(1); })"
step "subpath ./mcp resolves" node -e "import('flare-agent-runtime/mcp').then(m => { if (!m.startStdioServer) process.exit(1); })"
step "CommonJS require is refused with a clear error" node -e "try { require('flare-agent-runtime'); process.exit(1) } catch (e) { if (!/ERR_REQUIRE|ERR_PACKAGE_PATH_NOT_EXPORTED|No \"exports\"|require\(\) of ES Module|ES Module/i.test(String(e.code)+String(e.message))) { console.error(e); process.exit(1) } }"
step "npx flare-agent --help" npx --no-install flare-agent --help
step "types resolve for TypeScript importers" sh -c 'test -f node_modules/flare-agent-runtime/dist/index.d.ts'

# README "Install": first.mjs, verbatim.
cat > first.mjs <<'EOF'
import { createFlareAgentRuntime } from 'flare-agent-runtime';

const runtime = await createFlareAgentRuntime({
  network: 'coston2',
  policy: { agent: { name: 'demo' }, networks: ['coston2'] },
});

const feed = await runtime.flare.ftso.getFeed('FLR/USD');
console.log('FLR/USD =', feed.price);
EOF
step "README first.mjs prints a live FTSO price" sh -c 'node first.mjs 2>/dev/null | grep -E "^FLR/USD = [0-9.]+$"'
step "README: store created at .flare-agent/runtime.db" test -f .flare-agent/runtime.db
step "CLI status, read-only" sh -c 'npx --no-install flare-agent status --network coston2 --json 2>/dev/null | grep -q "\"network\""'

echo "RESULT pass=$pass fail=$fail dir=$WORK"
[ "$fail" -eq 0 ]
