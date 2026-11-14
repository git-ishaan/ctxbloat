import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { encodeProject } from "../src/sources/claude.js";

export const FIXTURES = new URL("../../test/fixtures/", import.meta.url);

export interface World {
  home: string;
  project: string;
  env: NodeJS.ProcessEnv;
}

const fixture = (name: string, project: string) => readFileSync(new URL(name, FIXTURES), "utf8").replaceAll("__PROJECT__", project.replaceAll("\\", "\\\\"));

/**
 * A temporary HOME with the fixture sessions filed where each agent keeps them, MCP servers configured in
 * ~/.claude.json (github, jira), the project's .mcp.json (figma) and ~/.codex/config.toml (linear, notion).
 */
export function world(opts: { agents?: ("claude" | "codex" | "gemini")[] } = {}): World {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ctxbloat-")));
  const home = join(root, "home");
  const project = join(root, "proj");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const agents = opts.agents ?? ["claude", "codex", "gemini"];
  if (agents.includes("claude")) {
    const dir = join(home, ".claude", "projects", encodeProject(project));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "s1.jsonl"), fixture("claude-1.jsonl", project));
    writeFileSync(join(dir, "s2.jsonl"), fixture("claude-2.jsonl", project));
  }
  if (agents.includes("codex")) {
    const dir = join(home, ".codex", "sessions", "2026", "11", "05");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rollout-2026-11-05T09-00-00-c1.jsonl"), fixture("codex-rollout.jsonl", project));
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.linear]\ncommand = "npx"\nargs = ["-y", "linear-mcp"]\n\n[mcp_servers.notion]\ncommand = "npx"\nargs = ["-y", "notion-mcp"]\n\n[mcp_servers.old]\ncommand = "old"\nenabled = false\n');
  }
  if (agents.includes("gemini")) {
    const dir = join(home, ".gemini", "tmp", createHash("sha256").update(project).digest("hex"), "chats");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session-g1.json"), fixture("gemini-chat.json", project));
  }
  writeFileSync(join(home, ".claude.json"), `${JSON.stringify({ numStartups: 3, mcpServers: { github: { command: "gh-mcp" }, jira: { command: "jira-mcp" } }, projects: { [project]: { allowedTools: [] } } }, null, 2)}\n`);
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { figma: { command: "figma-mcp" } } }));
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CTXBLOAT_HOME: join(home, ".ctxbloat") };
  return { home, project, env };
}

export async function run(w: World, argv: string[], extra: { cwd?: string; confirm?: () => Promise<boolean>; isTTY?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    cwd: extra.cwd ?? w.project,
    env: w.env,
    isTTY: extra.isTTY ?? false,
    ...(extra.confirm ? { confirm: extra.confirm } : {}),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}
