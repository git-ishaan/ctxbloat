import type { Agent, Session } from "../model.js";
import { claudeSessionFiles, readClaudeSession } from "./claude.js";
import { codexProject, codexSessionFiles, readCodexSession } from "./codex.js";
import { readCursorSessions } from "./cursor.js";
import { geminiSessionFiles, readGeminiSession } from "./gemini.js";

export const AGENTS: Agent[] = ["claude-code", "codex", "gemini", "cursor"];

/** The most recent sessions of each agent that ran in `project` (newest first), at most `limit` per agent. */
export function findSessions(env: NodeJS.ProcessEnv, project: string, agents: Agent[], limit: number): Session[] {
  const out: Session[] = [];
  const read = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined; // a file being written or in an unknown format: skipped, never fatal
    }
  };
  if (agents.includes("claude-code")) {
    for (const f of claudeSessionFiles(env, project).slice(0, limit)) {
      const s = read(() => readClaudeSession(f));
      if (s && s.requests.length > 0) out.push(s);
    }
  }
  if (agents.includes("codex")) {
    let n = 0;
    for (const f of codexSessionFiles(env)) {
      if (n >= limit) break;
      if (codexProject(f) !== project) continue;
      const s = read(() => readCodexSession(f));
      if (s && s.requests.length > 0) {
        out.push(s);
        n++;
      }
    }
  }
  if (agents.includes("gemini")) {
    for (const f of geminiSessionFiles(env, project).slice(0, limit)) {
      const s = read(() => readGeminiSession(f, project));
      if (s && s.items.length > 0) out.push(s);
    }
  }
  if (agents.includes("cursor")) out.push(...(read(() => readCursorSessions(env, project, limit)) ?? []));
  return out;
}
