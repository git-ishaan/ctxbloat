// Builds the MCP server weight table: the tool-definition size of each server in data/weight-servers.json, at its
// pinned version, measured with ctxbloat's own probe (so the numbers match what `ctxbloat --probe-mcp` reports).
// Writes data/weights.json and docs/weights.md. Starting a server runs its code: CI runs this, in a throwaway machine.
// Usage: npm run build && node scripts/weights.mjs
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeServer } from "../dist/src/probe.js";

const root = new URL("../", import.meta.url);
const { servers } = JSON.parse(readFileSync(new URL("data/weight-servers.json", root), "utf8"));
const version = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).version;
const tmp = mkdtempSync(join(tmpdir(), "ctxbloat-weights-"));
const rows = [];
for (const s of servers) {
  const args = ["-y", `${s.package}@${s.version}`, ...s.args.map((a) => a.replace("{tmp}", tmp))];
  // The first run downloads the package, so it gets more time than a normal probe.
  const r = await probeServer({ agent: "claude-code", name: s.name, configuredIn: "weights", scope: "user", command: "npx", args }, 180_000);
  rows.push({ name: s.name, package: s.package, version: s.version, ok: r.ok, tools: r.tools.length, tokens: r.tokens, ...(r.ok ? {} : { error: r.error }) });
  process.stderr.write(`${s.name}: ${r.ok ? `${r.tools.length} tools, ≈ ${r.tokens} tokens` : r.error}\n`);
}
rows.sort((a, b) => b.tokens - a.tokens);
const method = `ctxbloat ${version} probe: initialize, then tools/list (every page); tokens ≈ characters of {name, description, input_schema} ÷ 3.1`;
writeFileSync(new URL("data/weights.json", root), `${JSON.stringify({ method, servers: rows }, null, 2)}\n`);
const md = [
  "# MCP server weight table",
  "",
  "How many tokens each MCP server's tool definitions add to every request a coding agent makes, before you type anything.",
  "",
  `Measured by \`scripts/weights.mjs\` with ctxbloat ${version}'s probe: start the pinned version with \`npx\`, call \`initialize\` and \`tools/list\` (every page), and size each tool's name, description and input schema. Tokens are estimates (≈ characters ÷ 3.1, the estimate ctxbloat uses everywhere), so they compare servers fairly but aren't exact counts for any one model. Agents that load tools on demand (Claude Code's tool search) pay less up front.`,
  "",
  "| Server | Package | Version | Tools | ≈ Tokens |",
  "|---|---|---|---:|---:|",
  ...rows.map((r) => `| ${r.name} | \`${r.package}\` | ${r.version} | ${r.ok ? r.tools : "–"} | ${r.ok ? r.tokens.toLocaleString("en-US") : `not measured: ${r.error}`} |`),
  "",
  "Regenerate: `npm run build && node scripts/weights.mjs`. To add a server or correct a number, edit `data/weight-servers.json` or open an issue.",
  "",
].join("\n");
writeFileSync(new URL("docs/weights.md", root), md);
if (rows.some((r) => !r.ok)) process.exitCode = 1;
