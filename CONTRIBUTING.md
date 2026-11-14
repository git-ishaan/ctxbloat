# Contributing to ctxbloat

Thanks for helping. Small, focused pull requests are easiest to review. New agent adapters, waste detectors and fixes are the most useful contributions.

## Setup

Requires Node.js 22.18 or newer.

```bash
git clone https://github.com/git-ishaan/ctxbloat.git
cd ctxbloat
npm install                 # installs and builds
npm test                    # builds, then runs the suite on synthetic fixtures (no network, no real sessions)
bash scripts/examples.sh    # runs every documented command in a throwaway HOME
node scripts/fixtures.mjs   # regenerates test/fixtures
node scripts/weights.mjs    # regenerates the weight table (starts the pinned MCP servers; CI runs it)
```

## Project layout

```
src/sources/   session readers: claude.ts, codex.ts, gemini.ts, cursor.ts
src/tokens.ts  the size estimate
src/rules.ts   rules files and their sections
src/mcp.ts     configured MCP servers per agent
src/probe.ts   the MCP probe
src/analyze.ts overhead, composition, waste, fixes
src/fix.ts     apply with backup, undo
src/report.ts  terminal, HTML, card
src/cli.ts     commands and flags
```

## Rules

- Fixtures are synthetic. Never commit real session files: they contain your conversations and code.
- Never print message text or tool output; sizes, names and paths only.
- Read-only by default; `fix --apply` changes only agent config files, with a backup.
- New dependencies need a reason in the pull request description.
- Weight-table changes: pin an exact version, at least two weeks old.
