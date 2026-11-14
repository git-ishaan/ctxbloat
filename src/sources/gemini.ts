import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Item, Request, Session } from "../model.js";
import { charsOf } from "../tokens.js";

export const geminiHome = (env: NodeJS.ProcessEnv) => join(env.HOME || homedir(), ".gemini");

/** Gemini CLI keeps a project's chats in ~/.gemini/tmp/<sha256 of the project path>/chats/. */
export function geminiSessionFiles(env: NodeJS.ProcessEnv, project: string): string[] {
  const dir = join(geminiHome(env), "tmp", createHash("sha256").update(project).digest("hex"), "chats");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

interface GeminiMessage {
  type: string;
  content?: unknown;
  timestamp?: string;
  tokens?: { input?: number; output?: number };
  toolCalls?: { name?: string; args?: Record<string, unknown>; result?: unknown }[];
}

/** A Gemini CLI chat: each model message carries `tokens.input`, the size of the request that produced it. */
export function readGeminiSession(file: string, project: string): Session {
  const data = JSON.parse(readFileSync(file, "utf8")) as { sessionId?: string; startTime?: string; messages?: GeminiMessage[] };
  const items: Item[] = [];
  const requests: Request[] = [];
  for (const m of data.messages ?? []) {
    if (m.type === "user") items.push({ kind: "user", chars: charsOf(m.content) });
    else if (m.type === "gemini") {
      if (m.tokens?.input) requests.push({ at: items.length, context: m.tokens.input, output: m.tokens.output ?? 0 });
      items.push({ kind: "assistant", chars: charsOf(m.content) });
      for (const c of m.toolCalls ?? []) {
        const path = c.args?.file_path ?? c.args?.absolute_path ?? c.args?.path;
        const label = typeof path === "string" ? path : typeof c.args?.command === "string" ? c.args.command.split(/\s+/).slice(0, 2).join(" ") : undefined;
        const tool = c.name === "read_file" ? "read" : (c.name ?? "tool");
        items.push({ kind: "tool_call", tool, ...(label ? { label } : {}), chars: charsOf(c.args) });
        items.push({ kind: "tool_result", tool, ...(label ? { label } : {}), chars: charsOf(c.result) });
      }
    }
  }
  return { agent: "gemini", id: data.sessionId ?? file, file, project, started: data.startTime ? new Date(data.startTime) : undefined, items, requests };
}
