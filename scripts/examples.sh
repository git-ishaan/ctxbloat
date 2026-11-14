#!/usr/bin/env bash
# Runs the commands documented in README.md and docs/guide.md against the synthetic fixtures in a throwaway HOME.
# CI runs this so documented behavior can't silently break.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
bin="$root/dist/src/bin.js"
ctxbloat() { node "$bin" "$@"; }
expect_exit() {
  local want=$1
  shift
  set +e
  "$@" > /dev/null 2>&1
  local got=$?
  set -e
  if [ "$got" -ne "$want" ]; then
    echo "expected exit $want, got $got: $*" >&2
    exit 1
  fi
}

ctxbloat --help > /dev/null
ctxbloat --version

# The test suite's world: fixture sessions for Claude Code, Codex and Gemini CLI, MCP servers configured.
eval "$(node --input-type=module -e '
import { world } from "./dist/test/helpers.js";
const w = world();
const slash = (p) => p.replaceAll("\\", "/"); // Git Bash on Windows
console.log(`export HOME="${slash(w.home)}" CTXBLOAT_HOME="${slash(w.env.CTXBLOAT_HOME)}" PROJECT="${slash(w.project)}"`);
')"
case "$HOME" in *ctxbloat-*/home) ;; *) echo "test HOME wasn't set up" >&2; exit 1 ;; esac
trap 'rm -rf "${HOME%/home}"' EXIT
cd "$PROJECT"

ctxbloat
ctxbloat --details
ctxbloat --agent claude-code --sessions 5
ctxbloat --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); if (r.agents.length !== 3 || r.fixes[0].kind !== "automatic") process.exit(1)'
ctxbloat --html --out-dir "$HOME"
test -s "$HOME/ctxbloat-report.html"
ctxbloat fix
expect_exit 2 ctxbloat fix --apply < /dev/null
ctxbloat fix --apply --yes
ctxbloat undo --list
expect_exit 1 ctxbloat compare
ctxbloat card --out-dir "$HOME"
test -s "$HOME/ctxbloat-card.svg"
ctxbloat undo
expect_exit 2 ctxbloat undo
expect_exit 2 ctxbloat --agent copilot
expect_exit 2 ctxbloat dance
echo "examples: ok"
