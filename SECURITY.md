# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting: on the repository, go to **Security → Report a vulnerability**. You'll get a reply within a week.

## Scope

ctxbloat reads local agent session files and agent config files, and never contacts the network. It writes only the report files you ask for, backups under `~/.ctxbloat`, and, with `fix --apply` after confirmation, `~/.claude.json` and `.claude/settings.local.json`. With `--probe-mcp` it starts the MCP servers you configured.

Especially welcome: ways to make ctxbloat print or write message content or tool output, write files other than those above, start anything other than your configured servers, leave probed processes running, or make the HTML report load anything from the network.

## Supported versions

Security fixes are released for the latest minor version.
