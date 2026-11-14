import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Agent } from "./model.js";
import { codexHome } from "./sources/codex.js";
import { geminiHome } from "./sources/gemini.js";
import { homedir } from "node:os";

export interface ServerConfig {
  agent: Agent;
  name: string;
  /** Where it's configured, for the report and for fixes. */
  configuredIn: string;
  /** user: every project; local: this project in the user file; project: the project's own file. */
  scope: "user" | "local" | "project";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

const readJson = (path: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

function servers(agent: Agent, table: unknown, configuredIn: string, scope: ServerConfig["scope"], skip: Set<string> = new Set()): ServerConfig[] {
  if (!table || typeof table !== "object") return [];
  const out: ServerConfig[] = [];
  for (const [name, raw] of Object.entries(table as Record<string, Record<string, unknown>>)) {
    if (skip.has(name) || !raw || typeof raw !== "object" || raw.enabled === false || raw.disabled === true) continue;
    const s: ServerConfig = { agent, name, configuredIn, scope };
    if (typeof raw.command === "string") s.command = raw.command;
    if (Array.isArray(raw.args)) s.args = raw.args.map(String);
    if (raw.env && typeof raw.env === "object") s.env = Object.fromEntries(Object.entries(raw.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    const url = raw.url ?? raw.httpUrl ?? raw.serverUrl;
    if (typeof url === "string") s.url = url;
    out.push(s);
  }
  return out;
}

/** MCP servers each agent would load in `project`, minus the ones already disabled there. */
export function configuredServers(env: NodeJS.ProcessEnv, project: string, agents: Agent[]): ServerConfig[] {
  const out: ServerConfig[] = [];
  const home = env.HOME || homedir();
  if (agents.includes("claude-code")) {
    const userFile = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json");
    const user = readJson(userFile) ?? {};
    const proj = ((user.projects as Record<string, Record<string, unknown>> | undefined) ?? {})[project] ?? {};
    const disabled = new Set([...((proj.disabledMcpServers as string[] | undefined) ?? [])]);
    const settingsLocal = readJson(join(project, ".claude", "settings.local.json")) ?? {};
    const settings = readJson(join(project, ".claude", "settings.json")) ?? {};
    const rejected = new Set([...((proj.disabledMcpjsonServers as string[] | undefined) ?? []), ...((settingsLocal.disabledMcpjsonServers as string[] | undefined) ?? []), ...((settings.disabledMcpjsonServers as string[] | undefined) ?? [])]);
    out.push(...servers("claude-code", user.mcpServers, userFile, "user", disabled));
    out.push(...servers("claude-code", proj.mcpServers, userFile, "local", disabled));
    out.push(...servers("claude-code", readJson(join(project, ".mcp.json"))?.mcpServers, join(project, ".mcp.json"), "project", new Set([...rejected, ...disabled])));
  }
  if (agents.includes("codex")) {
    for (const [file, scope] of [[join(codexHome(env), "config.toml"), "user"], [join(project, ".codex", "config.toml"), "project"]] as const) {
      if (!existsSync(file)) continue;
      try {
        out.push(...servers("codex", (parseToml(readFileSync(file, "utf8")) as { mcp_servers?: unknown }).mcp_servers, file, scope));
      } catch {
        // An unreadable config is reported by Codex itself; here it just contributes no servers.
      }
    }
  }
  if (agents.includes("gemini")) {
    out.push(...servers("gemini", readJson(join(geminiHome(env), "settings.json"))?.mcpServers, join(geminiHome(env), "settings.json"), "user"));
    out.push(...servers("gemini", readJson(join(project, ".gemini", "settings.json"))?.mcpServers, join(project, ".gemini", "settings.json"), "project"));
  }
  if (agents.includes("cursor")) {
    out.push(...servers("cursor", readJson(join(home, ".cursor", "mcp.json"))?.mcpServers, join(home, ".cursor", "mcp.json"), "user"));
    out.push(...servers("cursor", readJson(join(project, ".cursor", "mcp.json"))?.mcpServers, join(project, ".cursor", "mcp.json"), "project"));
  }
  return out;
}

/** Claude Code turns a server name into the middle of its tool names: mcp__<name>__<tool>, non-word characters as "_". */
export const claudeToolPrefix = (server: string) => `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__`;
