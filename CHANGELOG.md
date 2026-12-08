# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

### Added

- `ctxbloat`: fixed overhead before the first message (system prompt, built-in tools, MCP tool definitions per server, rules files) and what fills sessions, from Claude Code, Codex, Gemini CLI and Cursor session files. Totals from logged usage; the split estimated and marked ≈.
- Waste detectors: unused MCP servers, repeated file reads, noisy commands, oversized rules files; fixes ranked by tokens saved, automatic or suggestion.
- `--probe-mcp`: measures configured MCP servers' tool definitions (lists them first, 10s timeout, kills the process tree).
- `ctxbloat fix --apply` disables unused Claude Code MCP servers for one project, with preview, confirmation and backup; `ctxbloat undo`; `ctxbloat compare`; a before/after card with totals only.
- `--json` with a schema, and a single offline HTML report with a flame graph, treemap and table.
- The MCP server weight table script with pinned server versions.
- Rules-file lint: instructions an agent loads more than once, and instructions that contradict each other, with `path:line`.
- Compaction tracker: compacted sessions, automatic compactions, and what filled the context just before.
- `ctxbloat sessions` and `ctxbloat compare <a> <b>`: two sessions side by side.
- `ctxbloat check --max-overhead <n>`: a configuration budget per agent for CI, without sessions.
