# MCP server weight table

How many tokens each MCP server's tool definitions add to every request a coding agent makes, before you type anything.

Measured by `scripts/weights.mjs` with ctxbloat 0.1.0's probe: start the pinned version with `npx`, call `initialize` and `tools/list` (every page), and size each tool's name, description and input schema. Tokens are estimates (≈ characters ÷ 3.1, the estimate ctxbloat uses everywhere), so they compare servers fairly but aren't exact counts for any one model. Agents that load tools on demand (Claude Code's tool search) pay less up front.

| Server | Package | Version | Tools | ≈ Tokens |
|---|---|---|---:|---:|
| notion | `@notionhq/notion-mcp-server` | 2.6.1 | 24 | 24,096 |
| chrome-devtools | `chrome-devtools-mcp` | 1.12.0 | 32 | 8,966 |
| playwright | `@playwright/mcp` | 0.0.83 | 25 | 5,684 |
| filesystem | `@modelcontextprotocol/server-filesystem` | 2.1.0 | 14 | 2,610 |
| everything | `@modelcontextprotocol/server-everything` | 2.1.0 | 16 | 2,376 |
| context7 | `@upstash/context7-mcp` | 4.4.4 | 2 | 1,595 |
| memory | `@modelcontextprotocol/server-memory` | 2.0.1 | 9 | 1,445 |
| sequential-thinking | `@modelcontextprotocol/server-sequential-thinking` | 2.0.0 | 1 | 1,304 |

Regenerate: `npm run build && node scripts/weights.mjs`. To add a server or correct a number, edit `data/weight-servers.json` or open an issue.

