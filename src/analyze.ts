import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { claudeToolPrefix, configuredServers, type ServerConfig } from "./mcp.js";
import { type Agent, AGENT_LABELS, type Fix, type Item, type Part, type Report, type Request, type Session, UserError } from "./model.js";
import type { ProbeResult } from "./probe.js";
import { lintRules, rulesFiles, type RulesFile } from "./rules.js";
import { AGENTS, findSessions } from "./sources/index.js";
import { estimateTokens } from "./tokens.js";

export interface AnalyzeOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  agents?: Agent[];
  /** Most recent sessions per agent to analyze (default 20). */
  sessions?: number;
  /** Tool-definition sizes from --probe-mcp. */
  probe?: ProbeResult[];
  version?: string;
}

const READ_TOOLS = /^(?:Read|read|read_file|view|NotebookRead|read_many_files)$/;
const SHELL_TOOLS = /^(?:Bash|shell|exec_command|local_shell|run_shell_command|run_terminal_cmd|unified_exec)$/;
/** A command whose output averages this many tokens is "noisy". */
const NOISY_TOKENS = 4000;
/** A file read this many times in one session is a repeated read. */
const REPEAT_READS = 3;
const RULES_LIMIT = 3000;

const dense = (i: Item) => i.kind === "tool_call" || i.kind === "tool_result";
const est = (i: Item) => estimateTokens(i.chars, dense(i));

/** The project a session would be recorded under: the folder itself, or its git root if that's where agents ran. */
function projectCandidates(cwd: string): string[] {
  const out = [cwd];
  try {
    // git prints forward slashes on Windows too; resolve() gives the platform's form.
    const root = resolve(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    if (root && root !== cwd) out.push(root);
  } catch {
    // not a git repository
  }
  return out;
}

export interface SessionOverhead {
  total: number;
  parts: Part[];
  estimated: boolean;
}

/**
 * Fixed overhead of one session: what was in the context before the conversation. The first request's exact size
 * is split in proportion between what the transcript logged (system prompt, tool definitions), the rules files and
 * the visible messages, so the parts add up to the exact total. Agents that log no tool definitions get the rest
 * as "built-in tools and other".
 */
export function sessionOverhead(s: Session, rules: RulesFile[], probe: ProbeResult[] = []): SessionOverhead {
  const first = s.requests[0];
  const visible = s.items.slice(0, first?.at ?? s.items.length).reduce((t, i) => t + est(i), 0);
  const rulesTokens = rules.filter((r) => r.agent === s.agent).reduce((t, r) => t + r.tokens, 0);
  const sys = s.overhead ? estimateTokens(s.overhead.systemChars) : 0;
  const logged = s.overhead?.tools ?? [];
  const mcpPrefix = /^mcp__(.+?)__/;
  const byServer = new Map<string, number>();
  let builtin = 0;
  for (const t of logged) {
    const tokens = estimateTokens(t.chars, true);
    const m = mcpPrefix.exec(t.name);
    if (m) byServer.set(m[1] as string, (byServer.get(m[1] as string) ?? 0) + tokens);
    else builtin += tokens;
  }
  // MCP tools the agent doesn't log (Codex, Gemini): measured by --probe-mcp when available.
  if (logged.length === 0) for (const p of probe.filter((x) => x.agent === s.agent && x.ok)) byServer.set(p.server, p.tokens);
  const mcp = [...byServer.values()].reduce((a, b) => a + b, 0);

  if (!first) {
    // No usage logged (Cursor): only what can be measured, all estimated.
    const parts = partList([["Rules files", rulesTokens], ["MCP tool definitions", mcp, serverChildren(byServer, 1)]], true);
    return { total: parts.reduce((t, p) => t + p.tokens, 0), parts, estimated: true };
  }
  if (logged.length > 0) {
    const f = first.context / Math.max(1, sys + builtin + mcp + rulesTokens + visible);
    const parts = partList([["System prompt", sys * f], ["Built-in tools", builtin * f], ["MCP tool definitions", mcp * f, serverChildren(byServer, f)], ["Rules files", rulesTokens * f]], true);
    return { total: Math.round(first.context - visible * f), parts, estimated: true };
  }
  const total = Math.max(0, first.context - visible);
  const known = sys + rulesTokens + mcp;
  const scale = known > total ? total / known : 1;
  const parts = partList([["System prompt", sys * scale], ["Rules files", rulesTokens * scale], ["MCP tool definitions", mcp * scale, serverChildren(byServer, scale)], ["Built-in tools and other", Math.max(0, total - known * scale)]], true);
  return { total, parts, estimated: true };
}

function serverChildren(byServer: Map<string, number>, f: number): Part[] {
  return [...byServer].map(([name, t]) => ({ name, tokens: Math.round(t * f), estimated: true })).sort((a, b) => b.tokens - a.tokens);
}

function partList(list: [string, number, Part[]?][], estimated: boolean): Part[] {
  return list.filter(([, t]) => t >= 0.5).map(([name, t, children]) => ({ name, tokens: Math.round(t), estimated, ...(children && children.length > 0 ? { children } : {}) }));
}

/**
 * Context composition at a session's last request (or `at`, an earlier one): overhead plus each kind of item,
 * adding up to the logged size (A2).
 */
export function composition(s: Session, overhead: SessionOverhead, at?: Request): { context: number; parts: Part[] } {
  const last = at ?? s.requests.at(-1);
  const end = last?.at ?? s.items.length;
  const inContext = s.items.slice(contextStart(s, end), end);
  const groups = new Map<string, { tokens: number; children: Map<string, number> }>();
  const add = (name: string, tokens: number, child?: string) => {
    const g = groups.get(name) ?? { tokens: 0, children: new Map() };
    g.tokens += tokens;
    if (child) g.children.set(child, (g.children.get(child) ?? 0) + tokens);
    groups.set(name, g);
  };
  for (const i of inContext) {
    const t = est(i);
    if (i.kind === "tool_result" && READ_TOOLS.test(i.tool ?? "")) add("File reads", t, i.label);
    else if (i.kind === "tool_result" && SHELL_TOOLS.test(i.tool ?? "")) add("Command output", t, i.label);
    else if (i.kind === "tool_result" && /^mcp__/.test(i.tool ?? "")) add("MCP tool results", t, i.label);
    else if (i.kind === "tool_result") add("Other tool results", t, i.tool);
    else if (i.kind === "tool_call") add("Tool calls", t, i.tool);
    else if (i.kind === "attachment") add("Attachments and reminders", t, i.label);
    else if (i.kind === "summary") add("Compaction summary", t);
    else add("Conversation", t);
  }
  const estimatedTotal = [...groups.values()].reduce((a, g) => a + g.tokens, 0);
  const context = last ? last.context : overhead.total + estimatedTotal;
  const variable = Math.max(0, context - overhead.total);
  const f = estimatedTotal === 0 ? 0 : variable / estimatedTotal;
  const parts: Part[] = [{ name: "Fixed overhead", tokens: overhead.total, estimated: true, children: overhead.parts }];
  for (const [name, g] of groups) {
    const children = [...g.children].map(([n, t]) => ({ name: n, tokens: Math.round(t * f), estimated: true })).sort((a, b) => b.tokens - a.tokens).slice(0, 25);
    parts.push({ name, tokens: Math.round(g.tokens * f), estimated: true, ...(children.length > 0 ? { children } : {}) });
  }
  return { context, parts: parts.sort((a, b) => (a.name === "Fixed overhead" ? -1 : b.name === "Fixed overhead" ? 1 : b.tokens - a.tokens)) };
}

/** Servers each session called: Claude Code from tool names, Codex from its logged MCP events. */
function usedServers(s: Session, servers: ServerConfig[]): Set<string> {
  const used = new Set(s.usedServers ?? []);
  for (const i of s.items) if (i.kind === "tool_call" && i.tool) for (const sv of servers) if (i.tool.startsWith(claudeToolPrefix(sv.name)) || i.tool.startsWith(`${sv.name}__`)) used.add(sv.name);
  return used;
}

export interface Loaded {
  project: string;
  /** Newest first. */
  sessions: Session[];
  rules: RulesFile[];
}

/** The sessions recorded for the folder (or its git root), newest first, and the rules files their agents load. */
export function loadSessions(opts: AnalyzeOptions): Loaded {
  const agents = opts.agents ?? AGENTS;
  const limit = opts.sessions ?? 20;
  let project = opts.cwd;
  let sessions: Session[] = [];
  for (const candidate of projectCandidates(opts.cwd)) {
    sessions = findSessions(opts.env, candidate, agents, limit);
    if (sessions.length > 0) {
      project = candidate;
      break;
    }
  }
  if (sessions.length === 0) {
    throw new UserError(`No ${agents.map((a) => AGENT_LABELS[a]).join(", ")} sessions found for ${opts.cwd}. Run ctxbloat from the folder you start your agent in, after at least one session.`);
  }
  sessions.sort((a, b) => (b.started?.getTime() ?? 0) - (a.started?.getTime() ?? 0));
  return { project, sessions, rules: rulesFiles(opts.env, project, agents) };
}

export function analyze(opts: AnalyzeOptions): Report {
  const agents = opts.agents ?? AGENTS;
  const { project, sessions, rules } = loadSessions(opts);
  const servers = configuredServers(opts.env, project, agents);
  const notes: string[] = [];

  // Fixed overhead: the newest session, preferring one whose transcript records the request shape.
  const reference = sessions.find((s) => s.overhead && s.overhead.tools.length > 0 && s.requests.length > 0) ?? sessions.find((s) => s.requests.length > 0) ?? (sessions[0] as Session);
  const overhead = sessionOverhead(reference, rules, opts.probe);
  const overheadSource = reference.overhead && reference.overhead.tools.length > 0 ? `${AGENT_LABELS[reference.agent]}'s logged request (system prompt and tool definitions), split by estimate` : reference.requests.length > 0 ? `${AGENT_LABELS[reference.agent]}'s first request size minus the visible messages` : "measured rules files and probed MCP servers only";

  // During sessions: average share of each source at each session's last request.
  const shares = new Map<string, { share: number; children: Map<string, number> }>();
  let peak = 0;
  let requests = 0;
  const scored = sessions.filter((s) => s.requests.length > 0);
  for (const s of scored) {
    const c = composition(s, sessionOverhead(s, rules, opts.probe));
    peak += Math.max(...s.requests.map((r) => r.context));
    requests += s.requests.length;
    for (const p of c.parts) {
      const g = shares.get(p.name) ?? { share: 0, children: new Map() };
      g.share += c.context === 0 ? 0 : p.tokens / c.context;
      for (const ch of p.children ?? []) g.children.set(ch.name, (g.children.get(ch.name) ?? 0) + ch.tokens / scored.length);
      shares.set(p.name, g);
    }
  }
  const n = Math.max(1, scored.length);
  const during: Report["during"] = [...shares]
    .map(([name, g]) => ({ name, share: Math.round((g.share / n) * 1000) / 10, top: [...g.children].map(([c, t]) => ({ name: c, tokens: Math.round(t) })).sort((a, b) => b.tokens - a.tokens).slice(0, 10) }))
    .sort((a, b) => b.share - a.share);
  const newest = scored[0];
  const latest = newest ? { agent: newest.agent, id: newest.id, ...composition(newest, sessionOverhead(newest, rules, opts.probe)) } : null;

  // Waste.
  const repeated = new Map<string, { total: number; sessions: number }>();
  const noisy = new Map<string, { tokens: number; runs: number }>();
  for (const s of sessions) {
    const reads = new Map<string, number>();
    const f = scaleFor(s, rules, opts.probe);
    for (const i of s.items) {
      // Claude Code reads absolute paths, Codex's `cat` relative ones: both count as the same file.
      if (i.kind === "tool_result" && READ_TOOLS.test(i.tool ?? "") && i.label) {
        const file = shortPath(i.label, project);
        reads.set(file, (reads.get(file) ?? 0) + 1);
      }
      if (i.kind === "tool_result" && SHELL_TOOLS.test(i.tool ?? "") && i.label) {
        const g = noisy.get(i.label) ?? { tokens: 0, runs: 0 };
        g.tokens += est(i) * f;
        g.runs++;
        noisy.set(i.label, g);
      }
    }
    for (const [file, count] of reads) {
      if (count < REPEAT_READS) continue;
      const g = repeated.get(file) ?? { total: 0, sessions: 0 };
      g.total += count;
      g.sessions++;
      repeated.set(file, g);
    }
  }
  const repeatedReads = [...repeated].map(([file, g]) => ({ file, perSession: Math.round((g.total / g.sessions) * 10) / 10, sessions: g.sessions })).sort((a, b) => b.perSession * b.sessions - a.perSession * a.sessions);
  const noisyCommands = [...noisy].map(([command, g]) => ({ command, avgTokens: Math.round(g.tokens / g.runs), runs: g.runs })).filter((c) => c.avgTokens >= NOISY_TOKENS && c.runs >= 2).sort((a, b) => b.avgTokens * b.runs - a.avgTokens * a.runs);

  const serverTokens = new Map((overhead.parts.find((p) => p.name === "MCP tool definitions")?.children ?? []).map((c) => [c.name, c.tokens]));
  for (const p of opts.probe ?? []) if (p.ok && !serverTokens.has(p.server)) serverTokens.set(p.server, p.tokens);
  const unusedServers: Report["waste"]["unusedServers"] = [];
  for (const agent of agents) {
    const own = sessions.filter((s) => s.agent === agent);
    if (own.length === 0) continue;
    const used = new Set(own.flatMap((s) => [...usedServers(s, servers)]));
    for (const sv of servers.filter((x) => x.agent === agent)) {
      if (used.has(sv.name)) continue;
      const tokens = serverTokens.get(sv.name.replace(/[^a-zA-Z0-9_-]/g, "_")) ?? serverTokens.get(sv.name) ?? 0;
      const probed = (opts.probe ?? []).find((p) => p.server === sv.name && p.agent === agent);
      unusedServers.push({ agent, server: sv.name, configuredIn: sv.configuredIn, tools: probed?.tools.length ?? 0, tokens });
    }
  }
  // SF3: compactions, and the context's make-up at the last request before each one.
  const before = new Map<string, number>();
  let compactions = 0;
  for (const s of sessions) {
    const o = sessionOverhead(s, rules, opts.probe);
    for (const c of s.compactions ?? []) {
      const req = s.requests.filter((r) => r.at <= c).at(-1);
      if (!req) continue;
      compactions++;
      const comp = composition(s, o, req);
      for (const p of comp.parts) before.set(p.name, (before.get(p.name) ?? 0) + (comp.context === 0 ? 0 : p.tokens / comp.context));
    }
  }
  const compacted = sessions.filter((s) => (s.compactions?.length ?? 0) > 0);
  const claudeCompacted = compacted.filter((s) => s.agent === "claude-code");
  const compaction: Report["compaction"] = {
    sessions: sessions.length,
    compacted: compacted.length,
    compactions: compacted.reduce((t, s) => t + (s.compactions?.length ?? 0), 0),
    // Only Claude Code logs whether a compaction was automatic; null when no compacted session says.
    auto: claudeCompacted.length > 0 ? claudeCompacted.reduce((t, s) => t + (s.autoCompactions ?? 0), 0) : null,
    before: [...before].map(([name, share]) => ({ name, share: Math.round((share / Math.max(1, compactions)) * 1000) / 10 })).sort((a, b) => b.share - a.share),
  };

  const home = opts.env.HOME || homedir();
  const rulesLint = lintRules(rules, (p) => (shortPath(p, project) !== p ? shortPath(p, project) : p.startsWith(home) ? `~${p.slice(home.length)}` : p));

  const oversized = rules.filter((r) => r.tokens > RULES_LIMIT).map((r) => ({ path: r.path, tokens: r.tokens, sections: r.sections.slice(0, 5) }));

  // Fixes, biggest savings first.
  const fixes: Fix[] = [];
  const byAgent = new Map<Agent, typeof unusedServers>();
  for (const u of unusedServers) byAgent.set(u.agent, [...(byAgent.get(u.agent) ?? []), u]);
  for (const [agent, list] of byAgent) {
    const saves = list.reduce((t, u) => t + u.tokens, 0);
    fixes.push({
      id: `unused-mcp-${agent}`,
      title: `Disable unused MCP servers for ${AGENT_LABELS[agent]}: ${list.map((u) => u.server).join(", ")}`,
      kind: agent === "claude-code" ? "automatic" : "suggestion",
      savesPerTurn: saves,
      savesPer: "turn",
      detail: `Not called in the last ${byAgentCount(sessions, agent) === 1 ? "" : `${byAgentCount(sessions, agent)} `}${AGENT_LABELS[agent]} session${byAgentCount(sessions, agent) === 1 ? "" : "s"} here.${saves === 0 ? " Their tool definitions weren't measured: run with --probe-mcp, or they're loaded on demand." : ""}${agent === "claude-code" ? " ctxbloat fix --apply disables them for this project only (like /mcp), with a backup." : ` ${disableHint(agent)}`}`,
      action: { agent, servers: list.map((u) => u.server) },
    });
  }
  for (const c of noisyCommands.slice(0, 3)) fixes.push({ id: `noisy-${c.command}`, title: `Make "${c.command}" quieter (summary flags or a wrapper that prints failures only)`, kind: "suggestion", savesPerTurn: Math.max(0, c.avgTokens - 1000), savesPer: "occurrence", detail: `Its output averaged ≈ ${c.avgTokens.toLocaleString("en-US")} tokens over ${c.runs} runs.` });
  for (const r of oversized.slice(0, 2)) {
    const movable = r.sections.slice(0, 2);
    fixes.push({ id: `rules-${r.path}`, title: `Split ${shortPath(r.path, project)}: move ${movable.map((s) => `'${s.heading}'`).join(" and ")} to docs/ and reference them`, kind: "suggestion", savesPerTurn: movable.reduce((t, s) => t + s.tokens, 0), savesPer: "turn", detail: `It's ≈ ${r.tokens.toLocaleString("en-US")} tokens and loads into every session.` });
  }
  const dupTokens = rulesLint.duplicates.reduce((t, d) => t + d.tokens, 0);
  if (rulesLint.duplicates.length > 0) fixes.push({ id: "rules-duplicates", title: `Remove ${rulesLint.duplicates.length} repeated line${rulesLint.duplicates.length === 1 ? "" : "s"} from your rules files`, kind: "suggestion", savesPerTurn: dupTokens, savesPer: "turn", detail: `The same instruction is loaded more than once: ${rulesLint.duplicates.slice(0, 3).map((d) => d.places.join(" = ")).join("; ")}.` });
  if (rulesLint.conflicts.length > 0) fixes.push({ id: "rules-conflicts", title: `Resolve ${rulesLint.conflicts.length} contradicting instruction${rulesLint.conflicts.length === 1 ? "" : "s"} in your rules files`, kind: "suggestion", savesPerTurn: 0, savesPer: "turn", detail: `The agent gets opposite instructions: ${rulesLint.conflicts.slice(0, 3).map((c) => `${c.a.place} vs ${c.b.place}`).join("; ")}.` });
  // A rules-file note only helps for the project's own files, not temp files or screenshots elsewhere.
  for (const r of repeatedReads.filter((x) => inProject(x.file, project)).slice(0, 2)) fixes.push({ id: `reads-${r.file}`, title: `Add a short note about ${shortPath(r.file, project)} to your rules file`, kind: "suggestion", savesPerTurn: 0, savesPer: "turn", detail: `It's read ${r.perSession}× per session on average (${r.sessions} session${r.sessions === 1 ? "" : "s"}); a summary the agent can trust avoids re-reading it.` });
  fixes.sort((a, b) => (b.savesPer === "turn" ? b.savesPerTurn : b.savesPerTurn / 4) - (a.savesPer === "turn" ? a.savesPerTurn : a.savesPerTurn / 4));

  if (sessions.some((s) => s.estimatedOnly)) notes.push("Cursor doesn't log token usage: its numbers are estimates from message sizes.");
  if (!opts.probe && servers.some((s) => s.agent !== "claude-code" && sessions.some((x) => x.agent === s.agent))) notes.push("MCP tool definitions for Codex, Gemini CLI and Cursor aren't in their logs; run with --probe-mcp to measure them.");

  return {
    version: opts.version ?? "",
    project,
    agents: agents.map((agent) => ({ agent, sessions: sessions.filter((s) => s.agent === agent).length })).filter((a) => a.sessions > 0),
    overhead: { total: overhead.total, parts: overhead.parts, estimated: overhead.estimated, source: overheadSource, agent: reference.agent, ...(reference.started && !Number.isNaN(reference.started.getTime()) ? { started: reference.started.toISOString() } : {}) },
    during,
    latest,
    averages: { peakContext: Math.round(peak / n), requests: Math.round(requests / n) },
    waste: { repeatedReads, noisyCommands, unusedServers, rulesFiles: oversized, rulesLint },
    compaction,
    fixes,
    notes,
  };
}

export interface SessionSummary {
  agent: Agent;
  id: string;
  started?: string;
  requests: number;
  peakContext: number;
  compactions: number;
  overhead: SessionOverhead;
}

export function summarizeSession(s: Session, rules: RulesFile[]): SessionSummary {
  return {
    agent: s.agent,
    id: s.id,
    ...(s.started && !Number.isNaN(s.started.getTime()) ? { started: s.started.toISOString() } : {}),
    requests: s.requests.length,
    peakContext: Math.max(0, ...s.requests.map((r) => r.context)),
    compactions: s.compactions?.length ?? 0,
    overhead: sessionOverhead(s, rules),
  };
}

/** The one session whose id starts with `prefix` (case ignored). */
export function findSession(sessions: Session[], prefix: string): Session {
  const matches = sessions.filter((s) => s.id.toLowerCase().startsWith(prefix.toLowerCase()));
  if (matches.length === 1) return matches[0] as Session;
  if (matches.length === 0) throw new UserError(`No session starts with "${prefix}". ctxbloat sessions lists them.`);
  throw new UserError(`"${prefix}" matches ${matches.length} sessions (${matches.slice(0, 4).map((s) => s.id.slice(0, 12)).join(", ")}…). Give more of the id.`);
}

/** Per-session factor from estimates to the exact logged size, used to scale command output. */
function scaleFor(s: Session, rules: RulesFile[], probe?: ProbeResult[]): number {
  if (s.requests.length === 0) return 1;
  const o = sessionOverhead(s, rules, probe);
  const last = s.requests.at(-1) as Session["requests"][number];
  const estimated = s.items.slice(contextStart(s, last.at), last.at).reduce((t, i) => t + est(i), 0);
  return estimated === 0 ? 1 : Math.max(0.2, Math.min(5, (last.context - o.total) / estimated));
}

/** Where the context of a request at item `at` begins: the last compaction before it. */
const contextStart = (s: Session, at: number) => Math.max(0, ...(s.compactions ?? []).filter((c) => c < at));

const byAgentCount = (sessions: Session[], agent: Agent) => sessions.filter((s) => s.agent === agent).length;
/** Relative paths (Codex logs them) are inside the project; absolute ones only under it. */
export const inProject = (file: string, project: string) => !isAbsolute(file) || shortPath(file, project) !== file;

/** A path inside the project as "src/x.ts" (either separator, since agents log both on Windows); others unchanged. */
export function shortPath(p: string, project: string): string {
  const [a, b] = [p.replaceAll("\\", "/"), project.replaceAll("\\", "/")];
  return a.startsWith(`${b}/`) ? a.slice(b.length + 1) : p;
}

function disableHint(agent: Agent): string {
  if (agent === "codex") return "Set enabled = false in that server's [mcp_servers.<name>] table (~/.codex/config.toml, or a project .codex/config.toml).";
  if (agent === "gemini") return 'Remove it from "mcpServers" in .gemini/settings.json for this project, or add "excludeMCPServers".';
  return "Remove it from .cursor/mcp.json for this project, or turn it off in Cursor's MCP settings.";
}
