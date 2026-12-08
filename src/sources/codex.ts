import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Item, Request, Session } from "../model.js";
import { charsOf } from "../tokens.js";
import { commandLabel } from "./claude.js";

export const codexHome = (env: NodeJS.ProcessEnv) => env.CODEX_HOME || join(env.HOME || homedir(), ".codex");

/** Every rollout file under ~/.codex/sessions, newest first. The project is read from each file's session_meta. */
export function codexSessionFiles(env: NodeJS.ProcessEnv): string[] {
  const root = join(codexHome(env), "sessions");
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name.endsWith(".jsonl")) out.push(p);
      else if (depth < 4 && statSync(p).isDirectory()) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return out.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/** The project of a rollout, from its first line (session_meta), without reading the rest. */
export function codexProject(file: string): string | undefined {
  try {
    const first = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
    const r = JSON.parse(first) as { type?: string; payload?: { cwd?: string } };
    return r.type === "session_meta" ? r.payload?.cwd : undefined;
  } catch {
    return undefined;
  }
}

/** Shell commands that read a file: cat, sed -n, nl, head, tail, less on one path. */
const READ = /^(?:cat|nl(?:\s+-\w+)*|head(?:\s+-n?\s*\d+)?|tail(?:\s+-n?\s*\d+)?|sed\s+-n\s+'[^']*'|less)\s+(?:-[\w-]+\s+)*(['"]?)([^\s|;&'"]+)\1\s*$/;

/**
 * A Codex rollout as items and requests. token_count events carry the exact usage of each request
 * (last_token_usage.input_tokens includes cached input). Codex logs its base instructions and developer instructions,
 * so they're measured instead of estimated.
 */
export function readCodexSession(file: string): Session {
  const items: Item[] = [];
  const requests: Request[] = [];
  const calls = new Map<string, { tool: string; label?: string }>();
  const used = new Set<string>();
  let systemChars = 0;
  let toolChars: { name: string; chars: number }[] = [];
  let project: string | undefined;
  let started: Date | undefined;
  let id = file;
  const compactions: number[] = [];
  let developerSeen = false;
  const injected = new Set<string>();
  // token_count comes after the response it measures; the request held only the items before that response began.
  let responseStart: number | undefined;
  const output = () => {
    responseStart ??= items.length;
  };

  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let r: { type?: string; timestamp?: string; payload?: Record<string, unknown> };
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const p = r.payload ?? {};
    if (!started && r.timestamp) started = new Date(r.timestamp);
    if (r.type === "session_meta") {
      project = p.cwd as string | undefined;
      id = (p.id as string | undefined) ?? id;
      systemChars += ((p.base_instructions as { text?: string } | undefined)?.text ?? "").length;
      toolChars = ((p.dynamic_tools as { name?: string }[] | undefined) ?? []).map((t) => ({ name: t.name ?? "tool", chars: charsOf(t) }));
      continue;
    }
    if (r.type === "turn_context" && !developerSeen && typeof p.developer_instructions === "string") {
      systemChars += p.developer_instructions.length;
      developerSeen = true;
      continue;
    }
    if (r.type === "compacted") {
      compactions.push(items.length);
      items.push({ kind: "summary", chars: charsOf(p.replacement_history ?? p.message) });
      continue;
    }
    if (r.type === "event_msg" && p.type === "token_count") {
      const u = (p.info as { last_token_usage?: { input_tokens?: number; output_tokens?: number } } | null)?.last_token_usage;
      if (u?.input_tokens) requests.push({ at: responseStart ?? items.length, context: u.input_tokens, output: u.output_tokens ?? 0 });
      responseStart = undefined;
      continue;
    }
    if (r.type === "event_msg" && p.type === "mcp_tool_call_end") {
      const server = (p.invocation as { server?: string } | undefined)?.server;
      if (server) used.add(server);
      continue;
    }
    if (r.type !== "response_item") continue;
    if (p.type === "message") {
      const text = ((p.content as { text?: string }[] | undefined) ?? []).reduce((s, c) => s + (c.text?.length ?? 0), 0);
      const first = ((p.content as { text?: string }[] | undefined) ?? [])[0]?.text ?? "";
      if (p.role === "assistant") {
        output();
        items.push({ kind: "assistant", chars: text });
      }
      // AGENTS.md, environment context and other injected blocks arrive as tagged user/developer messages.
      else if (p.role === "developer" || /^\s*<[\w_-]+>/.test(first)) {
        const label = /^\s*<([\w_-]+)>/.exec(first)?.[1] ?? "instructions";
        // A resumed or forked rollout replays its opening blocks: the same AGENTS.md or environment block again
        // before the first request isn't sent twice, and counting it would eat the fixed overhead.
        const key = `${label}:${text}`;
        if (requests.length === 0 && injected.has(key)) continue;
        injected.add(key);
        items.push({ kind: "attachment", label, chars: text });
      }
      else items.push({ kind: "user", chars: text });
    } else if (p.type === "function_call" || p.type === "custom_tool_call") {
      output();
      const name = String(p.name ?? "tool");
      const label = codexLabel(name, (p.arguments ?? p.input) as string | undefined);
      calls.set(String(p.call_id ?? ""), { tool: label.read ? "read" : name, ...(label.label ? { label: label.label } : {}) });
      items.push({ kind: "tool_call", tool: label.read ? "read" : name, ...(label.label ? { label: label.label } : {}), chars: charsOf(p.arguments ?? p.input) + name.length });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const call = calls.get(String(p.call_id ?? ""));
      items.push({ kind: "tool_result", tool: call?.tool ?? "tool", ...(call?.label ? { label: call.label } : {}), chars: charsOf(p.output) });
    }
  }
  const session: Session = { agent: "codex", id, file, project, started, items, requests, overhead: { systemChars, tools: toolChars }, ...(compactions.length > 0 ? { compactions } : {}) };
  if (used.size > 0) session.usedServers = [...used];
  return session;
}

function codexLabel(name: string, args: string | undefined): { label?: string; read?: boolean } {
  if (!args) return {};
  let command: string | undefined;
  try {
    const parsed = JSON.parse(args) as { command?: string | string[]; cmd?: string };
    const c = parsed.command ?? parsed.cmd;
    command = Array.isArray(c) ? (c[0] === "bash" || c[0] === "zsh" || c[0] === "sh" ? c.at(-1) : c.join(" ")) : c;
  } catch {
    return name === "apply_patch" ? { label: "apply_patch" } : {};
  }
  if (!command) return {};
  const read = READ.exec(command.trim());
  if (read) return { label: read[2] as string, read: true };
  return { label: commandLabel(command) };
}
