import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Item, LoggedOverhead, Request, Session } from "../model.js";
import { charsOf } from "../tokens.js";

/** ~/.claude (or CLAUDE_CONFIG_DIR). */
const claudeHome = (env: NodeJS.ProcessEnv) => env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");

/** Claude Code names each project's folder after its path with "/" and "." replaced by "-". */
export const encodeProject = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");

/** Session files for a project, newest first. */
export function claudeSessionFiles(env: NodeJS.ProcessEnv, project: string): string[] {
  const dir = join(claudeHome(env), "projects", encodeProject(project));
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

interface Block {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
}

/**
 * One Claude Code transcript as items and requests. Usage is logged on each assistant record; records that split
 * one API response share a message id, so usage is counted once per id. Subagent records (isSidechain) are left out:
 * they run in their own context.
 */
export function readClaudeSession(file: string): Session {
  const items: Item[] = [];
  const requests: Request[] = [];
  const seenMessages = new Set<string>();
  const tools = new Map<string, { tool: string; label?: string }>();
  let overhead: LoggedOverhead | undefined;
  let project: string | undefined;
  let started: Date | undefined;
  const compactions: number[] = [];
  let autoCompactions = 0;
  let id = file.split(/[\\/]/).at(-1)?.replace(/\.jsonl$/, "") ?? file;

  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.isSidechain === true) continue;
    if (typeof r.sessionId === "string") id = r.sessionId;
    if (!project && typeof r.cwd === "string") project = r.cwd;
    if (!started && typeof r.timestamp === "string") started = new Date(r.timestamp);

    // Newer versions log the exact system prompt and tool definitions sent with requests.
    if (r.type === "api-request-shape" && !overhead) {
      const shape = r.shape as { system?: { text?: string }[]; tools?: { name: string; description?: string; input_schema?: unknown }[] } | undefined;
      if (shape) overhead = { systemChars: (shape.system ?? []).reduce((s, b) => s + (b.text?.length ?? 0), 0), tools: (shape.tools ?? []).map((t) => ({ name: t.name, chars: charsOf({ name: t.name, description: t.description, input_schema: t.input_schema }) })) };
      continue;
    }
    if (r.type === "system" && r.subtype === "compact_boundary") {
      compactions.push(items.length);
      if ((r.compactMetadata as { trigger?: string } | undefined)?.trigger === "auto") autoCompactions++;
      continue;
    }
    if (r.type === "attachment") {
      const a = r.attachment as { type?: string; content?: unknown; memory?: unknown; text?: unknown } | undefined;
      // What an attachment adds to the context: memory files, hook output, file contents, reminders.
      const chars = charsOf(a?.content ?? a?.memory ?? a?.text ?? "");
      if (chars > 0) items.push({ kind: "attachment", label: a?.type ?? "attachment", chars });
      continue;
    }
    const message = r.message as { id?: string; role?: string; content?: unknown; usage?: Record<string, number> } | undefined;
    if (!message) continue;

    if (r.type === "user") {
      if (r.isCompactSummary === true) {
        items.push({ kind: "summary", chars: charsOf(message.content) });
        continue;
      }
      if (typeof message.content === "string") {
        items.push({ kind: "user", chars: message.content.length });
        continue;
      }
      for (const b of (message.content as Block[]) ?? []) {
        if (b.type === "tool_result") {
          const call = tools.get(b.tool_use_id ?? "");
          items.push({ kind: "tool_result", tool: call?.tool ?? "unknown", ...(call?.label ? { label: call.label } : {}), chars: charsOf(b.content) });
        } else if (b.type === "text") items.push({ kind: "user", chars: b.text?.length ?? 0 });
        else if (b.type === "image") items.push({ kind: "user", label: "image", chars: 6000 });
      }
      continue;
    }
    if (r.type === "assistant") {
      for (const b of (message.content as Block[]) ?? []) {
        if (b.type === "text") items.push({ kind: "assistant", chars: b.text?.length ?? 0 });
        else if (b.type === "tool_use" && b.name) {
          const label = toolLabel(b.name, b.input ?? {});
          tools.set(b.id ?? "", { tool: b.name, ...(label ? { label } : {}) });
          items.push({ kind: "tool_call", tool: b.name, ...(label ? { label } : {}), chars: charsOf(b.input) + b.name.length });
        }
        // Thinking from earlier turns isn't kept in the context, so it isn't attributed.
      }
      const u = message.usage;
      if (u && message.id && !seenMessages.has(message.id)) {
        seenMessages.add(message.id);
        // The request was sent before this response: it held everything up to the previous items.
        const atItem = items.length - ((message.content as Block[]) ?? []).filter((b) => b.type === "text" || b.type === "tool_use").length;
        requests.push({ at: Math.max(0, atItem), context: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0 });
      }
    }
  }
  return { agent: "claude-code", id, file, project, started, items, requests, ...(overhead ? { overhead } : {}), ...(compactions.length > 0 ? { compactions, autoCompactions } : {}) };
}

/** A short, content-free label: the file a tool read, the first words of a command, the MCP server. */
function toolLabel(tool: string, input: Record<string, unknown>): string | undefined {
  const mcp = /^mcp__(.+?)__/.exec(tool);
  if (mcp) return mcp[1];
  const path = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof path === "string") return path;
  if (typeof input.command === "string") return commandLabel(input.command);
  if (typeof input.pattern === "string") return undefined;
  return undefined;
}

/** "npm test -- --watch=false 2>&1 | tail" → "npm test"; "cd x && pytest -q" → "pytest". */
export function commandLabel(command: string): string {
  // The output usually comes from the last real step of a chain: "npm ci && npm test" → "npm test".
  const steps = command.split(/&&|;|\|\|/).map((s) => s.split("|")[0]?.trim() ?? "").filter(Boolean);
  const last = steps.filter((s) => !/^(cd|export|source|set|echo|true|sleep|mkdir)\b/.test(s)).at(-1) ?? steps.at(-1) ?? command;
  const words = last.replace(/^\s*(?:[A-Z_]+=\S+\s+)+/, "").split(/\s+/).filter((w) => w && !w.startsWith("-") && !/[<>]/.test(w));
  const runner = /^(npm|pnpm|yarn|bun|npx|go|cargo|python3?|uv|poetry|make|git|docker|kubectl)$/.test(words[0] ?? "");
  return (runner ? words.slice(0, 2) : words.slice(0, 1)).join(" ") || command.slice(0, 20);
}
