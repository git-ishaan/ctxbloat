# ctxbloat usage guide

## 1. Install and requirements

Node.js 22.18 or newer. `npm install -g github:git-ishaan/ctxbloat` (or `npx ctxbloat` once it's on npm). No configuration and no account: ctxbloat reads files your agents already wrote.

## 2. Quick start

```bash
cd ~/code/your-project     # the folder you start your agent in
ctxbloat                   # overhead, what fills sessions, top 3 fixes
ctxbloat --details         # every finding and how each number was made
ctxbloat --html            # ctxbloat-report.html: flame graph, treemap, table
ctxbloat fix               # all fixes and what --apply would change
```

ctxbloat matches sessions by folder: the folder you're in, or its git root. Run it after at least one agent session there.

## 3. Commands and flags

| Command | What it does |
|---|---|
| `ctxbloat` | The report |
| `ctxbloat fix` | Lists every fix with savings; shows the files and keys `--apply` would change |
| `ctxbloat fix --apply` | Asks, backs up the files, then makes the automatic fix (`--yes` skips the question) |
| `ctxbloat undo` | Reverts the last applied fix (`--list` shows backups, `--id <id>` picks one, `--exact` restores bytes even if the file changed) |
| `ctxbloat compare` | Fixed overhead when you applied the fix vs the newest session since |
| `ctxbloat card` | Writes `ctxbloat-card.svg` with before/after totals only |

| Flag | Meaning |
|---|---|
| `--agent claude-code,codex` | Only these agents (`claude-code`, `codex`, `gemini`, `cursor`) |
| `--sessions <n>` | Most recent sessions per agent (default 20) |
| `--details` | Every finding, rules-file sections, how estimates were made |
| `--json` | The report as JSON ([schema](../schema/report.schema.json)) |
| `--html` | Write the HTML report |
| `--out-dir <dir>` | Where `--html` and `card` write (default: current folder) |
| `--probe-mcp` | Start configured MCP servers to measure their tool definitions |

Exit codes: 0 done; 1 nothing to do (`fix --apply` with no automatic fix, `compare` with no fix or no new session, an answer of "no"); 2 usage or runtime error.

### Reading the report

- **Context before your first message** is what every request carries before any conversation. Totals come from the agent's logged usage; the split is estimated. MCP servers are listed by name in `--details` and in the HTML report.
- **During sessions** is the average share of each source in the context at the end of a session. The note on each line names the biggest item.
- **Saves per turn** is how many tokens leave every request after the fix. **Per run** is per run of that command.
- **Never used** means none of the server's tools were called in the analyzed sessions of that agent in this project.

### Probing MCP servers

Codex, Gemini CLI and Cursor don't log tool definitions, and Claude Code doesn't log tools it loads on demand. `--probe-mcp` measures them:

1. It lists every configured server (name and command) before starting any.
2. It starts each one, sends `initialize` and `tools/list`, reads every page of tools, and sizes each tool's name, description and schema.
3. It stops the server and every process it started. A server that doesn't answer in 10 seconds is stopped too.

Starting a server runs its code with your environment, so only use it with servers you trust. Remote (URL) servers aren't probed.

## 4. Supported inputs and formats

| Agent | Where ctxbloat looks | Environment override |
|---|---|---|
| Claude Code | `~/.claude/projects/<folder>/*.jsonl`, MCP in `~/.claude.json` and `.mcp.json` | `CLAUDE_CONFIG_DIR` |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl`, MCP in `~/.codex/config.toml` and `.codex/config.toml` | `CODEX_HOME` |
| Gemini CLI | `~/.gemini/tmp/<project hash>/chats/*.json`, MCP in `settings.json` | – |
| Cursor | Cursor's `state.vscdb` databases, MCP in `.cursor/mcp.json` | `CURSOR_USER_DIR` (ctxbloat's own) |

Backups live in `~/.ctxbloat/backups/<id>/` (`CTXBLOAT_HOME` to move it), one copy per changed file plus a `manifest.json`.

## 5. CI and automation

`ctxbloat --json` gives the full report for scripts. For example, fail when fixed overhead grows past a budget:

```bash
ctxbloat --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(r.overhead.total > 15000 ? 1 : 0)'
```

A built-in `--max-overhead` check for team repos is planned (F10) but not built.

## 6. Troubleshooting

- **"No sessions found"**: run ctxbloat from the folder you start the agent in, after at least one session. Claude Code stores sessions per exact folder; a subfolder of a git repository also finds sessions recorded at its root.
- **MCP servers show no token count**: their tools weren't in the logs (loaded on demand, or another agent). Use `--probe-mcp`.
- **`fix --apply` says a file changed while reviewing**: an agent wrote the file between the preview and the write. Nothing was changed; run it again, ideally with your agent closed.
- **`undo` says it removed only ctxbloat's entries**: Claude Code rewrote `~/.claude.json` after the fix. Your other changes were kept. Use `--exact` to restore the old file as it was.
- **Cursor numbers look off**: Cursor doesn't log usage, so its numbers are estimates from text sizes.

## 7. FAQ

**Does it upload anything?** No. It reads local files and writes only the report files you ask for, backups, and the config change you confirm.

**Why estimates at all?** Agents log how big each request was, not what was in it. ctxbloat splits the exact total by the size of each piece of text.

**Will disabling a server break anything?** Only for this project, and only for servers you never called here. `ctxbloat undo` or `/mcp` turns them back on.
