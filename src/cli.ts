import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { analyze, findSession, loadSessions, sessionOverhead, summarizeSession } from "./analyze.js";
import { checkConfig } from "./check.js";
import { applyPlan, listBackups, planFix, previewPlan, undo } from "./fix.js";
import { configuredServers } from "./mcp.js";
import { type Agent, AGENT_LABELS, type Report, UserError } from "./model.js";
import { probeServer, type ProbeResult } from "./probe.js";
import { renderCard, renderCheck, renderCompare, renderHtml, renderSessions, renderTerminal } from "./report.js";
import { AGENTS } from "./sources/index.js";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const HELP = `ctxbloat: see what fills your coding agent's context window, then fix it

Usage
  ctxbloat                 overhead before your first message, what fills sessions, top fixes
  ctxbloat fix             preview every fix; --apply makes the automatic one (with a backup)
  ctxbloat undo            revert the last applied fix (--list shows backups, --id picks one)
  ctxbloat compare         fixed overhead when you applied the fix vs now (start a new session first)
  ctxbloat compare <a> <b> two sessions side by side: overhead by source, MCP servers, peak, compactions
  ctxbloat sessions        recent sessions here, with the ids compare takes
  ctxbloat check           what your rules files and MCP servers cost each agent; works in CI without sessions
  ctxbloat card            write ctxbloat-card.svg: before/after numbers only

Options
  --agent <list>      claude-code, codex, gemini, cursor (comma-separated; default: all found)
  --sessions <n>      most recent sessions per agent to analyze (default 20)
  --details           every finding, and how each estimate was made
  --json              machine-readable report (schema/report.schema.json)
  --html              write ctxbloat-report.html: flame graph, treemap and table in one offline file
  --out-dir <dir>     where --html and card write (default: current folder)
  --probe-mcp         start your configured MCP servers to measure their tool definitions (lists them first)
  --max-overhead <n>  with check: exit 1 if any agent's configuration costs more than n tokens
  --apply             with fix: make the automatic fix after the preview
  --yes               with fix --apply: don't ask for confirmation
  --exact             with undo: restore the backup byte for byte even if the file changed since
  -h, --help / -v, --version

ctxbloat reads your agents' local session files and never uploads anything. ≈ marks estimates.
Exit codes: 0 done, 1 nothing to do (fix/undo/compare) or over budget (check), 2 usage or runtime error.`;

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  confirm?: (question: string) => Promise<boolean>;
  probe?: typeof probeServer;
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        agent: { type: "string" },
        sessions: { type: "string" },
        details: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        html: { type: "boolean", default: false },
        "out-dir": { type: "string" },
        "probe-mcp": { type: "boolean", default: false },
        "max-overhead": { type: "string" },
        apply: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
        exact: { type: "boolean", default: false },
        list: { type: "boolean", default: false },
        id: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun ctxbloat --help for usage.`);
    return 2;
  }
  const v = args.values;
  if (v.help) return io.stdout(HELP), 0;
  if (v.version) return io.stdout(VERSION), 0;
  const command = args.positionals[0] ?? "report";
  const extra = args.positionals.length - 1;
  if (!["report", "fix", "undo", "compare", "card", "sessions", "check"].includes(command) || (extra > 0 && !(command === "compare" && extra === 2))) {
    io.stderr(`Unknown command: ${args.positionals.join(" ")}\nRun ctxbloat --help for usage.`);
    return 2;
  }
  try {
    const agents = parseAgents(v.agent);
    const sessions = v.sessions === undefined ? 20 : Number(v.sessions);
    if (!Number.isInteger(sessions) || sessions < 1) throw new UserError("--sessions takes a whole number of 1 or more.");
    let cwd = resolve(io.cwd);
    try {
      cwd = realpathSync.native(cwd);
    } catch {
      // keep the path as given
    }
    const outDir = resolve(cwd, v["out-dir"] ?? ".");

    if (command === "undo") {
      if (v.list) {
        const all = listBackups(io.env);
        io.stdout(all.length === 0 ? "No backups." : all.map((m) => `${m.id}  ${m.project}  disabled ${m.servers.join(", ")}`).join("\n"));
        return all.length === 0 ? 1 : 0;
      }
      const r = undo(io.env, { ...(v.id ? { id: v.id } : {}), exact: v.exact });
      io.stdout(`Undid the fix from ${r.manifest.created} (${r.manifest.servers.join(", ")} enabled again for ${r.manifest.project}):`);
      for (const f of r.files) io.stdout(`  ${f.path}: ${f.how}`);
      return 0;
    }

    let budget: number | undefined;
    if (v["max-overhead"] !== undefined) {
      budget = Number(v["max-overhead"]);
      if (!Number.isInteger(budget) || budget < 1) throw new UserError("--max-overhead takes a whole number of tokens, like 15000.");
      if (command !== "check") throw new UserError("--max-overhead goes with ctxbloat check.");
    }
    if (command === "sessions" || (command === "compare" && extra === 2)) {
      const loaded = loadSessions({ cwd, env: io.env, sessions: command === "compare" ? Math.max(sessions, 500) : sessions, ...(agents ? { agents } : {}) });
      if (command === "sessions") {
        const list = loaded.sessions.map((s) => summarizeSession(s, loaded.rules));
        io.stdout(v.json ? JSON.stringify({ project: loaded.project, sessions: list }, null, 2) : renderSessions(loaded.project, list));
        return 0;
      }
      const [a, b] = [findSession(loaded.sessions, args.positionals[1] as string), findSession(loaded.sessions, args.positionals[2] as string)].map((s) => summarizeSession(s, loaded.rules));
      io.stdout(v.json ? JSON.stringify({ project: loaded.project, a, b }, null, 2) : renderCompare(a as ReturnType<typeof summarizeSession>, b as ReturnType<typeof summarizeSession>));
      return 0;
    }

    let probe: ProbeResult[] | undefined;
    if (v["probe-mcp"]) probe = await runProbe(io, cwd, agents ?? AGENTS, v.json);
    if (command === "check") {
      const result = checkConfig({ env: io.env, cwd, agents: agents ?? AGENTS, ...(probe ? { probe } : {}), ...(budget !== undefined ? { budget } : {}), logged: loggedMcp(io.env, cwd, agents ?? AGENTS) });
      io.stdout(v.json ? JSON.stringify(result, null, 2) : renderCheck(result));
      return result.agents.some((x) => x.over) ? 1 : 0;
    }
    const report = analyze({ cwd, env: io.env, sessions, version: VERSION, ...(agents ? { agents } : {}), ...(probe ? { probe } : {}) });

    if (command === "compare" || command === "card") {
      const last = listBackups(io.env).find((m) => m.project === report.project);
      const after = last && report.overhead.agent === "claude-code" && report.overhead.started !== undefined && report.overhead.started > last.created ? report.overhead.total : undefined;
      if (command === "card") {
        const path = join(outDir, "ctxbloat-card.svg");
        writeFileSync(path, renderCard(last?.before.total ?? report.overhead.total, last ? after : undefined));
        io.stdout(`Wrote ${path}${last && after === undefined ? " (current overhead only: start a new session after the fix for before/after)" : ""}`);
        return 0;
      }
      if (!last) {
        io.stderr("Nothing to compare: no fix was applied for this project. Run ctxbloat fix --apply first.");
        return 1;
      }
      if (after === undefined) {
        io.stderr(`No session started after the fix (${last.created}). Start a new agent session here, then run ctxbloat compare.`);
        return 1;
      }
      const saved = last.before.total - after;
      io.stdout(`Fixed overhead before your first message\n  before the fix   ≈ ${last.before.total.toLocaleString("en-US")} tokens   (${last.created.slice(0, 10)})\n  now              ≈ ${after.toLocaleString("en-US")} tokens\n  ${saved >= 0 ? "saved" : "grew by"}            ≈ ${Math.abs(saved).toLocaleString("en-US")} tokens on every request\n\nctxbloat card writes a shareable image of this.`);
      return 0;
    }

    if (command === "fix") return await fix(io, report, v.apply, v.yes, v.json);

    if (v.json) io.stdout(JSON.stringify(report, null, 2));
    else io.stdout(renderTerminal(report, { details: v.details }));
    if (v.html) {
      const path = join(outDir, "ctxbloat-report.html");
      writeFileSync(path, renderHtml(report));
      io.stderr(`Wrote ${path}`);
    }
    return 0;
  } catch (err) {
    if (err instanceof UserError) {
      io.stderr(err.message);
      return 2;
    }
    throw err;
  }
}

/** MCP tool-definition sizes from the newest Claude Code session that logs them; empty in CI or without sessions. */
function loggedMcp(env: NodeJS.ProcessEnv, cwd: string, agents: Agent[]): Map<string, number> {
  if (!agents.includes("claude-code")) return new Map();
  try {
    const { sessions, rules } = loadSessions({ cwd, env, agents: ["claude-code"], sessions: 5 });
    const ref = sessions.find((s) => (s.overhead?.tools.length ?? 0) > 0 && s.requests.length > 0);
    const mcp = ref ? sessionOverhead(ref, rules).parts.find((p) => p.name === "MCP tool definitions") : undefined;
    return new Map((mcp?.children ?? []).map((c) => [c.name, c.tokens]));
  } catch (err) {
    if (err instanceof UserError) return new Map();
    throw err;
  }
}

function parseAgents(value: string | undefined): Agent[] | undefined {
  if (!value) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((a) => !AGENTS.includes(a as Agent));
  if (bad.length > 0) throw new UserError(`Unknown agent: ${bad.join(", ")}. Use ${AGENTS.join(", ")}.`);
  return list as Agent[];
}

/** A4: list every server before starting any, then probe them one at a time. */
async function runProbe(io: CliIo, cwd: string, agents: Agent[], json: boolean): Promise<ProbeResult[]> {
  const servers = configuredServers(io.env, cwd, agents);
  const say = json ? io.stderr : io.stdout;
  if (servers.length === 0) {
    say("--probe-mcp: no MCP servers are configured for this project.");
    return [];
  }
  say(`--probe-mcp will start ${servers.length} configured MCP server${servers.length === 1 ? "" : "s"} (10s each, then stopped):`);
  for (const s of servers) say(`  ${AGENT_LABELS[s.agent]}: ${s.name}  ${s.command ? [s.command, ...(s.args ?? [])].join(" ") : (s.url ?? "")}`);
  const results: ProbeResult[] = [];
  for (const s of servers) {
    const r = await (io.probe ?? probeServer)(s);
    results.push(r);
    say(`  ${s.name}: ${r.ok ? `${r.tools.length} tools, ≈ ${r.tokens.toLocaleString("en-US")} tokens` : `not measured (${r.error})`}`);
  }
  say("");
  return results;
}

async function fix(io: CliIo, report: Report, apply: boolean, yes: boolean, json: boolean): Promise<number> {
  const plan = planFix(report, io.env);
  if (json) {
    io.stdout(JSON.stringify({ fixes: report.fixes, apply: plan ? { servers: plan.servers, files: plan.changes.map((c) => ({ path: c.path, key: c.key, added: c.added })) } : null }, null, 2));
    if (!apply) return 0;
  }
  if (!json) {
    if (report.fixes.length === 0) {
      io.stdout("No fixes found: this setup is already lean.");
      return 1;
    }
    for (const [i, f] of report.fixes.entries()) {
      const saves = f.savesPerTurn > 0 ? ` (saves ≈ ${f.savesPerTurn.toLocaleString("en-US")} tokens ${f.savesPer === "turn" ? "per turn" : "per run"})` : "";
      io.stdout(`${i + 1}. [${f.kind}] ${f.title}${saves}\n   ${f.detail}`);
    }
    io.stdout("");
  }
  if (!plan) {
    io.stdout("No automatic fix to apply here: the fixes above are suggestions for you to make.");
    return apply ? 1 : 0;
  }
  io.stdout(`${apply ? "Will change" : "ctxbloat fix --apply would change"}:\n${previewPlan(plan)}`);
  if (!apply) return 0;
  if (!yes) {
    if (!io.isTTY || !io.confirm) throw new UserError("Not a terminal, so ctxbloat can't ask for confirmation. Add --yes to apply without asking.");
    io.stdout("Close running Claude Code sessions for this project first: they rewrite ~/.claude.json.");
    if (!(await io.confirm("Apply? [y/N] "))) {
      io.stdout("Nothing changed.");
      return 1;
    }
  }
  const m = applyPlan(plan, report, io.env);
  io.stdout(`Done. Backup: ${m.id} (ctxbloat undo reverts it). Start a new session here, then run ctxbloat compare.`);
  return 0;
}
