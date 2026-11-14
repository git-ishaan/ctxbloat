import { spawn } from "node:child_process";
import type { ServerConfig } from "./mcp.js";
import { charsOf, estimateTokens } from "./tokens.js";

export interface ProbeResult {
  server: string;
  agent: string;
  ok: boolean;
  tools: { name: string; tokens: number }[];
  tokens: number;
  error?: string;
}

const TIMEOUT_MS = 10_000;

/**
 * Starts one configured stdio MCP server, asks for its tools (initialize → tools/list), measures their definitions,
 * and kills it with its whole process tree. Starting a server runs its code, so this only ever runs servers the user
 * configured, and only with --probe-mcp.
 */
export function probeServer(s: ServerConfig, timeoutMs = TIMEOUT_MS): Promise<ProbeResult> {
  const base = { server: s.name, agent: s.agent };
  if (!s.command) return Promise.resolve({ ...base, ok: false, tools: [], tokens: 0, error: s.url ? "remote server (URL): not probed" : "no command" });
  return new Promise((resolve) => {
    const child = spawn(s.command as string, s.args ?? [], { env: { ...process.env, ...s.env }, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", shell: process.platform === "win32" });
    let buffer = "";
    let done = false;
    const tools: { name: string; tokens: number }[] = [];
    const finish = (r: Omit<ProbeResult, "server" | "agent">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child.pid);
      resolve({ ...base, ...r });
    };
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    const timer = setTimeout(() => finish({ ok: false, tools, tokens: sum(tools), error: `no answer within ${timeoutMs / 1000}s` }), timeoutMs);
    child.on("error", (err) => finish({ ok: false, tools: [], tokens: 0, error: err.message }));
    child.on("exit", (code) => finish({ ok: tools.length > 0, tools, tokens: sum(tools), ...(tools.length > 0 ? {} : { error: `exited (${code})` }) }));
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d: Buffer) => {
      buffer += d.toString();
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line.startsWith("{")) continue;
        let msg: { id?: number; result?: { tools?: { name: string; description?: string; inputSchema?: unknown }[]; nextCursor?: string }; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) return finish({ ok: false, tools: [], tokens: 0, error: msg.error.message ?? "initialize failed" });
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (typeof msg.id === "number" && msg.id >= 2) {
          for (const t of msg.result?.tools ?? []) tools.push({ name: t.name, tokens: estimateTokens(charsOf({ name: t.name, description: t.description, input_schema: t.inputSchema }), true) });
          if (msg.result?.nextCursor && msg.id < 50) send({ jsonrpc: "2.0", id: msg.id + 1, method: "tools/list", params: { cursor: msg.result.nextCursor } });
          else finish({ ok: true, tools, tokens: sum(tools) });
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ctxbloat", version: "0" } } });
  });
}

const sum = (tools: { tokens: number }[]) => tools.reduce((s, t) => s + t.tokens, 0);

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    // already exited
  }
}
