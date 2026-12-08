import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { shortPath } from "./analyze.js";
import { configuredServers } from "./mcp.js";
import type { Agent } from "./model.js";
import type { ProbeResult } from "./probe.js";
import { rulesFiles } from "./rules.js";

export interface CheckItem {
  kind: "rules" | "mcp";
  name: string;
  /** null: an MCP server with no known size (not in the weight table, not probed). */
  tokens: number | null;
  source: string;
}

export interface CheckResult {
  project: string;
  budget?: number;
  agents: { agent: Agent; total: number; unmeasured: number; over: boolean; items: CheckItem[] }[];
}

interface Weight {
  name: string;
  package: string;
  ok: boolean;
  tokens: number;
}

const WEIGHTS: Weight[] = (JSON.parse(readFileSync(new URL("../../data/weights.json", import.meta.url), "utf8")) as { servers: Weight[] }).servers.filter((w) => w.ok);

/** The weight-table entry for a configured server: its npm package appears in the command or arguments. */
function weightFor(command: string | undefined, args: string[] = []): Weight | undefined {
  const words = [command ?? "", ...args].map((w) => w.replace(/@[^@/]*$/, ""));
  return WEIGHTS.find((w) => words.includes(w.package));
}

/**
 * F10: what each agent's configuration costs before the first message: its rules files and its MCP servers' tool
 * definitions. Works without any sessions (in CI). The agent's own system prompt and built-in tools aren't included,
 * since only a session records them; `budget` applies to each agent separately.
 */
export function checkConfig(opts: { env: NodeJS.ProcessEnv; cwd: string; agents: Agent[]; probe?: ProbeResult[]; budget?: number; logged?: Map<string, number> }): CheckResult {
  const home = opts.env.HOME || homedir();
  const label = (p: string) => (shortPath(p, opts.cwd) !== p ? shortPath(p, opts.cwd) : p.startsWith(home) ? `~${p.slice(home.length)}` : p);
  const rules = rulesFiles(opts.env, opts.cwd, opts.agents);
  const servers = configuredServers(opts.env, opts.cwd, opts.agents);
  const agents: CheckResult["agents"] = [];
  for (const agent of opts.agents) {
    const items: CheckItem[] = rules.filter((r) => r.agent === agent).map((r) => ({ kind: "rules", name: label(r.path), tokens: r.tokens, source: "file size" }));
    for (const s of servers.filter((x) => x.agent === agent)) {
      const probed = opts.probe?.find((p) => p.agent === agent && p.server === s.name && p.ok);
      // Claude Code logs each server's tool definitions; the newest session's numbers beat the weight table.
      const logged = agent === "claude-code" ? opts.logged?.get(s.name.replace(/[^a-zA-Z0-9_-]/g, "_")) : undefined;
      const weight = probed || logged !== undefined ? undefined : weightFor(s.command, s.args);
      const tokens = probed?.tokens ?? logged ?? weight?.tokens ?? null;
      const source = probed ? "--probe-mcp" : logged !== undefined ? "logged in your newest Claude Code session" : weight ? `weight table (${weight.package})` : s.url ? "remote server, not measured" : "not measured (run with --probe-mcp)";
      items.push({ kind: "mcp", name: s.name, tokens, source });
    }
    // Servers the session loaded that no config file ctxbloat reads lists (plugins, claude.ai connectors).
    if (agent === "claude-code") {
      const configured = new Set(servers.filter((x) => x.agent === agent).map((x) => x.name.replace(/[^a-zA-Z0-9_-]/g, "_")));
      for (const [name, tokens] of opts.logged ?? []) if (!configured.has(name)) items.push({ kind: "mcp", name, tokens, source: "logged in your newest Claude Code session (plugin or connector)" });
    }
    if (items.length === 0) continue;
    const total = items.reduce((t, i) => t + (i.tokens ?? 0), 0);
    agents.push({ agent, total, unmeasured: items.filter((i) => i.tokens === null).length, over: opts.budget !== undefined && total > opts.budget, items });
  }
  return { project: opts.cwd, ...(opts.budget !== undefined ? { budget: opts.budget } : {}), agents };
}
