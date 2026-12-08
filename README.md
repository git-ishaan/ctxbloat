# ctxbloat

**See what fills your coding agent's context window, then fix it.** ctxbloat reads the session files Claude Code, Codex, Gemini CLI and Cursor already keep on your machine and shows where the tokens go: MCP tool definitions, rules files, repeated file reads, huge command output. Then it fixes what it safely can.

```
$ ctxbloat

ctxbloat · last 2 Claude Code + 1 Codex + 1 Gemini CLI sessions in ~/code/api

  Context before your first message   ≈ 12,331 tokens
    System prompt              ≈   2,500
    Built-in tools             ≈   2,070
    MCP tool definitions       ≈   7,761   (3 servers; 2 never used)

  During sessions (average share of the context at the end of a session)
    Fixed overhead              57.4%   biggest: MCP tool definitions
    File reads                  24.4%   src/types.ts read 3.3× per session
    Command output              13.9%   npm test output avg ≈ 16,096 tokens

  Top fixes                                                    saves
  1  Disable unused MCP servers for Claude Code: jira, figma    ≈ 6,113 per turn
     automatic (ctxbloat fix --apply)
  2  Make "npm test" quieter (summary flags or a wrapper tha…   ≈ 15,096 per run
     suggestion
  3  Disable unused MCP servers for Codex: notion
     suggestion
```

<sub>Real output on the test suite's fixture sessions.</sub>

```bash
npm install -g ctxbloat     # Node 22.18+; or run it once with npx ctxbloat
cd ~/code/your-project && ctxbloat
```

## What it shows you

- **Context before your first message:** the fixed overhead every request pays: system prompt, built-in tools, each MCP server's tool definitions, rules files (CLAUDE.md and its imports, AGENTS.md, GEMINI.md, Cursor rules).
- **What fills sessions:** file reads, command output, MCP tool results, conversation, compaction summaries, as an average share of the context, with the biggest items.
- **Waste:** MCP servers you never call in this project, files read 3+ times per session, commands whose output is huge, rules files that are too big (with their largest sections), instructions loaded twice across CLAUDE.md and its imports, and instructions that contradict each other ("Always use tabs" in one file, "Never use tabs" in another).
- **Compactions:** how many sessions hit compaction (and how many of those were automatic, because the context was full), and what filled the context just before.
- **Fixes with savings:** each one says how many tokens it saves per turn (or per run) and whether ctxbloat can make it or you do.
- **A flame graph and treemap** (`--html`) of one session, in a single offline file with a table view.

## Fixing

```bash
ctxbloat fix              # every fix, and exactly what --apply would change
ctxbloat fix --apply      # asks, backs up, then disables unused Claude Code MCP servers for this project only
ctxbloat compare          # after a new session: overhead before the fix vs now
ctxbloat card             # ctxbloat-card.svg: "38,400 → 12,100 tokens", nothing else
ctxbloat undo             # put it back
ctxbloat sessions         # recent sessions with their ids
ctxbloat compare a1b2 c3d4   # any two sessions side by side: overhead by source and MCP server, peak, compactions
```

## In CI

```bash
ctxbloat check --max-overhead 15000
```

`check` adds up what each agent's configuration costs before the first message, its rules files and its MCP servers' tool definitions, and exits 1 when an agent is over the budget. It needs no sessions, so it runs in CI on a fresh checkout. MCP servers are sized from the [weight table](docs/weights.md) by their npm package, or with `--probe-mcp`; servers it can't size are listed, and the total is then a lower bound. The agent's own system prompt and built-in tools come on top.

The automatic fix does what Claude Code's `/mcp` toggle does: it adds the servers to `disabledMcpServers` for this project in `~/.claude.json`, or to `disabledMcpjsonServers` in `.claude/settings.local.json` for servers from the project's `.mcp.json`. Other agents get the exact edit to make. `undo` restores the backup byte for byte, or, if Claude Code has rewritten the file since, removes only ctxbloat's entries.

## How numbers are measured

- **Totals are exact.** They're the input token counts your agent logged for each request.
- **The split is estimated (≈).** Each item's share comes from its text size, scaled so the parts add up to the logged total. `--details` says how each number was made.
- **Fixed overhead** comes from Claude Code's logged request (the real system prompt and tool definitions) when it's there; otherwise it's the first request minus the messages in it.
- **MCP tool definitions** for agents that don't log them are measured with `--probe-mcp`, which starts each configured server, asks for its tools and stops it. It lists the servers before starting any, because starting a server runs its code.

## Privacy

ctxbloat only reads local files and sends nothing anywhere. It never prints tool output or message text, only sizes, tool names, file paths and command names. The card has totals only.

## Supported

| Agent | Sessions | Usage | MCP tools measured from | Automatic fix |
|---|---|---|---|---|
| Claude Code | `~/.claude/projects` | exact, per request | the logged request | yes |
| Codex | `~/.codex/sessions` | exact, per request | `--probe-mcp` | suggestion |
| Gemini CLI | `~/.gemini/tmp/*/chats` | exact, per request | `--probe-mcp` | suggestion |
| Cursor | Cursor's local databases | not logged: estimates | `--probe-mcp` | suggestion |

macOS, Linux and Windows; Node 22.18 or newer. The Cursor reader follows Cursor's documented storage and is tested on synthetic databases only.

## MCP server weight table

[docs/weights.md](docs/weights.md) lists how many tokens popular MCP servers' tool definitions cost, measured by [scripts/weights.mjs](scripts/weights.mjs) at pinned versions with the same probe.

## Compared with alternatives

| Tool | What it does | ctxbloat adds |
|---|---|---|
| Claude Code `/context` | A snapshot of one session | Every agent, waste across sessions, fixes |
| ContextFlame, ctxprof | Claude Code context profiling (Python) | Four agents, per-server MCP cost, fixes |
| ccusage | How many tokens you used, and cost | What filled them |

## More

[Usage guide](docs/guide.md) · [Decisions](docs/decisions.md) · [Phase 0 notes](docs/phase0.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md). MIT licensed.
