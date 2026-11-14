import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configuredServers } from "./mcp.js";
import { type Report, UserError } from "./model.js";

/** ~/.ctxbloat: backups of every file `fix --apply` changed. */
const ctxbloatHome = (env: NodeJS.ProcessEnv) => env.CTXBLOAT_HOME || join(env.HOME || homedir(), ".ctxbloat");

export interface FileChange {
  path: string;
  /** The JSON key that changes and the names added to it. */
  key: string;
  added: string[];
  before: string | undefined;
  after: string;
}

export interface FixPlan {
  project: string;
  servers: string[];
  changes: FileChange[];
}

export interface Manifest {
  id: string;
  created: string;
  project: string;
  servers: string[];
  files: { path: string; key: string; added: string[]; existed: boolean; backup: string; afterHash: string }[];
  /** Fixed overhead when the fix was applied, for `compare` and the card. */
  before: { total: number; parts: { name: string; tokens: number }[] };
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** Keeps the file's own indentation and trailing newline so the diff is only the change. */
function serialize(original: string | undefined, value: unknown): string {
  const indent = /^\{\r?\n([ \t]+)/.exec(original ?? "")?.[1] ?? "  ";
  return JSON.stringify(value, null, indent) + (original === undefined || original.endsWith("\n") ? "\n" : "");
}

function addNames(path: string, key: string, names: string[], pick: (root: Record<string, unknown>) => Record<string, unknown>): FileChange | undefined {
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  let root: Record<string, unknown>;
  try {
    root = before === undefined ? {} : (JSON.parse(before) as Record<string, unknown>);
  } catch {
    throw new UserError(`${path} isn't valid JSON, so ctxbloat won't change it.`);
  }
  const target = pick(root);
  const list = Array.isArray(target[key]) ? (target[key] as unknown[]).map(String) : [];
  const added = names.filter((n) => !list.includes(n));
  if (added.length === 0) return undefined;
  target[key] = [...list, ...added];
  return { path, key, added, before, after: serialize(before, root) };
}

/**
 * The automatic fix: disable the unused Claude Code MCP servers for this project only, the way /mcp does.
 * Servers from ~/.claude.json go in that project's disabledMcpServers; servers from the project's .mcp.json go in
 * .claude/settings.local.json disabledMcpjsonServers (personal, not committed).
 */
export function planFix(report: Report, env: NodeJS.ProcessEnv): FixPlan | undefined {
  const fix = report.fixes.find((f) => f.kind === "automatic" && f.action?.agent === "claude-code");
  if (!fix?.action) return undefined;
  const project = report.project;
  const configs = configuredServers(env, project, ["claude-code"]);
  const fromUser = fix.action.servers.filter((s) => configs.find((c) => c.name === s)?.scope !== "project");
  const fromProject = fix.action.servers.filter((s) => configs.find((c) => c.name === s)?.scope === "project");
  const changes: FileChange[] = [];
  if (fromUser.length > 0) {
    const userFile = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(env.HOME || homedir(), ".claude.json");
    const c = addNames(userFile, "disabledMcpServers", fromUser, (root) => {
      const projects = (root.projects ??= {}) as Record<string, Record<string, unknown>>;
      return (projects[project] ??= {});
    });
    if (c) changes.push(c);
  }
  if (fromProject.length > 0) {
    const c = addNames(join(project, ".claude", "settings.local.json"), "disabledMcpjsonServers", fromProject, (root) => root);
    if (c) changes.push(c);
  }
  return changes.length > 0 ? { project, servers: fix.action.servers, changes } : undefined;
}

/** A readable preview: which file, which key, which names get added. */
export function previewPlan(plan: FixPlan): string {
  const lines: string[] = [];
  for (const c of plan.changes) {
    lines.push(`  ${c.path}${c.before === undefined ? " (new file)" : ""}`);
    if (c.key === "disabledMcpServers") lines.push(`    projects["${plan.project}"].${c.key}`);
    else lines.push(`    ${c.key}`);
    for (const n of c.added) lines.push(`    + "${n}"`);
  }
  return lines.join("\n");
}

/** Backs up every file first, then writes each one atomically. Returns the backup id for `undo`. */
export function applyPlan(plan: FixPlan, report: Report, env: NodeJS.ProcessEnv, now = new Date()): Manifest {
  const id = now.toISOString().replace(/[:.]/g, "-");
  const dir = join(ctxbloatHome(env), "backups", id);
  mkdirSync(dir, { recursive: true });
  const manifest: Manifest = {
    id,
    created: now.toISOString(),
    project: plan.project,
    servers: plan.servers,
    files: [],
    before: { total: report.overhead.total, parts: report.overhead.parts.map((p) => ({ name: p.name, tokens: p.tokens })) },
  };
  plan.changes.forEach((c, i) => {
    const backup = `${i}.bak`;
    if (c.before !== undefined) writeFileSync(join(dir, backup), c.before);
    manifest.files.push({ path: c.path, key: c.key, added: c.added, existed: c.before !== undefined, backup, afterHash: hash(c.after) });
  });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const c of plan.changes) {
    // Refuse if the file changed between the preview and now (an agent wrote it meanwhile).
    const current = existsSync(c.path) ? readFileSync(c.path, "utf8") : undefined;
    if (current !== c.before) throw new UserError(`${c.path} changed while you were reviewing the preview. Nothing else was written; run ctxbloat fix again.`);
    mkdirSync(dirname(c.path), { recursive: true });
    const tmp = `${c.path}.ctxbloat-${process.pid}`;
    writeFileSync(tmp, c.after);
    renameSync(tmp, c.path);
  }
  return manifest;
}

export function listBackups(env: NodeJS.ProcessEnv): Manifest[] {
  const root = join(ctxbloatHome(env), "backups");
  if (!existsSync(root)) return [];
  const out: Manifest[] = [];
  for (const id of readdirSync(root).sort().reverse()) {
    try {
      out.push(JSON.parse(readFileSync(join(root, id, "manifest.json"), "utf8")) as Manifest);
    } catch {
      // an incomplete backup folder: ignored
    }
  }
  return out;
}

export interface UndoResult {
  manifest: Manifest;
  files: { path: string; how: "restored exactly" | "removed (it didn't exist before)" | "removed only ctxbloat's entries (the file changed since)" }[];
}

/**
 * Reverts the latest (or the given) fix. A file nobody touched since is restored byte for byte from the backup.
 * A file that changed since (Claude Code rewrites ~/.claude.json often) gets only ctxbloat's entries removed, so
 * newer changes survive; `exact` restores the backup anyway.
 */
export function undo(env: NodeJS.ProcessEnv, opts: { id?: string; exact?: boolean } = {}): UndoResult {
  const manifest = opts.id ? listBackups(env).find((m) => m.id === opts.id) : listBackups(env)[0];
  if (!manifest) throw new UserError(opts.id ? `No backup named ${opts.id}. ctxbloat undo --list shows them.` : "Nothing to undo: ctxbloat fix --apply hasn't changed anything yet.");
  const dir = join(ctxbloatHome(env), "backups", manifest.id);
  const result: UndoResult = { manifest, files: [] };
  for (const f of manifest.files) {
    const current = existsSync(f.path) ? readFileSync(f.path, "utf8") : undefined;
    const untouched = current !== undefined && hash(current) === f.afterHash;
    if (untouched || opts.exact || current === undefined) {
      if (f.existed) {
        writeFileSync(f.path, readFileSync(join(dir, f.backup)));
        result.files.push({ path: f.path, how: "restored exactly" });
      } else {
        rmSync(f.path, { force: true });
        result.files.push({ path: f.path, how: "removed (it didn't exist before)" });
      }
      continue;
    }
    const root = JSON.parse(current) as Record<string, unknown>;
    const target = f.key === "disabledMcpServers" ? ((root.projects as Record<string, Record<string, unknown>> | undefined)?.[manifest.project] ?? {}) : root;
    const before = f.existed ? (JSON.parse(readFileSync(join(dir, f.backup), "utf8")) as Record<string, unknown>) : {};
    const hadKey = f.key === "disabledMcpServers" ? (before.projects as Record<string, Record<string, unknown>> | undefined)?.[manifest.project]?.[f.key] !== undefined : before[f.key] !== undefined;
    const kept = (Array.isArray(target[f.key]) ? (target[f.key] as string[]) : []).filter((n) => !f.added.includes(n));
    if (kept.length === 0 && !hadKey) delete target[f.key];
    else target[f.key] = kept;
    writeFileSync(f.path, serialize(current, root));
    result.files.push({ path: f.path, how: "removed only ctxbloat's entries (the file changed since)" });
  }
  rmSync(dir, { recursive: true, force: true });
  return result;
}
