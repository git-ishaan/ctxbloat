import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Agent } from "./model.js";
import { estimateTokens } from "./tokens.js";

export interface RulesFile {
  path: string;
  agent: Agent;
  tokens: number;
  sections: { heading: string; tokens: number }[];
}

/** Rules files each agent loads for a project: CLAUDE.md (with @imports), AGENTS.md, GEMINI.md, Cursor rules. */
export function rulesFiles(env: NodeJS.ProcessEnv, project: string, agents: Agent[]): RulesFile[] {
  const home = env.HOME || homedir();
  const out: RulesFile[] = [];
  const add = (agent: Agent, path: string, follow: boolean) => {
    if (!existsSync(path) || out.some((r) => r.path === path)) return;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }
    out.push({ path, agent, tokens: estimateTokens(text.length), sections: sections(text) });
    // CLAUDE.md can import other files with "@path" lines; they're loaded too.
    if (follow) for (const m of text.matchAll(/^@([^\s]+)\s*$/gm)) {
      const target = (m[1] as string).replace(/^~(?=\/)/, home);
      add(agent, isAbsolute(target) ? target : resolve(dirname(path), target), true);
    }
  };
  if (agents.includes("claude-code")) {
    add("claude-code", join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "CLAUDE.md"), true);
    // Every CLAUDE.md from the project up to the root of the filesystem is loaded at start.
    for (let dir = project; ; dir = dirname(dir)) {
      add("claude-code", join(dir, "CLAUDE.md"), true);
      add("claude-code", join(dir, ".claude", "CLAUDE.md"), true);
      if (dirname(dir) === dir || dir === home) break;
    }
  }
  if (agents.includes("codex")) {
    add("codex", join(env.CODEX_HOME || join(home, ".codex"), "AGENTS.md"), false);
    add("codex", join(project, "AGENTS.md"), false);
  }
  if (agents.includes("gemini")) {
    add("gemini", join(home, ".gemini", "GEMINI.md"), false);
    add("gemini", join(project, "GEMINI.md"), false);
  }
  if (agents.includes("cursor")) {
    const dir = join(project, ".cursor", "rules");
    if (existsSync(dir)) for (const f of readdirSync(dir).filter((f) => /\.mdc?$/.test(f))) add("cursor", join(dir, f), false);
    add("cursor", join(project, ".cursorrules"), false);
  }
  return out;
}

/** Token size per Markdown heading, for "move this section out" suggestions. */
function sections(text: string): { heading: string; tokens: number }[] {
  const out: { heading: string; tokens: number }[] = [];
  let heading = "(top)";
  let chars = 0;
  for (const line of text.split("\n")) {
    const h = /^#{1,3}\s+(.+?)\s*#*$/.exec(line);
    if (h) {
      if (chars > 0) out.push({ heading, tokens: estimateTokens(chars) });
      heading = (h[1] as string).slice(0, 80);
      chars = 0;
    }
    chars += line.length + 1;
  }
  if (chars > 0) out.push({ heading, tokens: estimateTokens(chars) });
  return out.sort((a, b) => b.tokens - a.tokens);
}
