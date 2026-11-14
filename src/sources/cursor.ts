import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Item, Request, Session } from "../model.js";
import { charsOf } from "../tokens.js";

/** Cursor's user data folder per platform. */
function cursorUserDir(env: NodeJS.ProcessEnv): string {
  if (env.CURSOR_USER_DIR) return env.CURSOR_USER_DIR;
  const home = env.HOME || homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Cursor", "User");
  if (process.platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "Cursor", "User");
  return join(home, ".config", "Cursor", "User");
}

/** node:sqlite prints an "experimental" warning on some Node versions; only that warning is filtered. */
function openDb(path: string) {
  const original = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (/SQLite/i.test(typeof w === "string" ? w : w.message)) return;
    (original as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    return new DatabaseSync(path, { readOnly: true });
  } finally {
    process.emitWarning = original;
  }
}

/** Composer (chat) ids opened in the workspace whose folder is `project`. */
function composerIds(userDir: string, project: string): string[] {
  const storage = join(userDir, "workspaceStorage");
  if (!existsSync(storage)) return [];
  for (const dir of readdirSync(storage)) {
    let folder: string | undefined;
    try {
      folder = (JSON.parse(readFileSync(join(storage, dir, "workspace.json"), "utf8")) as { folder?: string }).folder;
    } catch {
      continue;
    }
    if (!folder?.startsWith("file://")) continue;
    let path: string;
    try {
      path = fileURLToPath(folder);
    } catch {
      continue;
    }
    if (path.replace(/[\\/]+$/, "") !== project.replace(/[\\/]+$/, "")) continue;
    const dbPath = join(storage, dir, "state.vscdb");
    if (!existsSync(dbPath)) return [];
    const db = openDb(dbPath);
    try {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'").get() as { value?: string | Uint8Array } | undefined;
      const value = row?.value === undefined ? "" : typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
      const data = value ? (JSON.parse(value) as { allComposers?: { composerId?: string }[] }) : {};
      return (data.allComposers ?? []).map((c) => c.composerId).filter((x): x is string => typeof x === "string");
    } catch {
      return [];
    } finally {
      db.close();
    }
  }
  return [];
}

interface Bubble {
  type?: number;
  text?: string;
  toolFormerData?: { name?: string; rawArgs?: string; result?: string };
  tokenCount?: { inputTokens?: number; outputTokens?: number };
}

/**
 * Cursor chats for a project, from Cursor's own databases (read-only). Cursor stores no per-request usage in most
 * versions, so these sessions are estimates only. Built from Cursor's documented storage layout; not yet checked
 * against a real install with conversations.
 */
export function readCursorSessions(env: NodeJS.ProcessEnv, project: string, limit: number): Session[] {
  const userDir = cursorUserDir(env);
  const ids = composerIds(userDir, project);
  const globalDb = join(userDir, "globalStorage", "state.vscdb");
  if (ids.length === 0 || !existsSync(globalDb)) return [];
  const db = openDb(globalDb);
  const sessions: Session[] = [];
  try {
    const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
    const text = (key: string) => {
      const row = get.get(key) as { value?: string | Uint8Array } | undefined;
      return row?.value === undefined ? undefined : typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
    };
    for (const id of ids) {
      const raw = text(`composerData:${id}`);
      if (!raw) continue;
      let composer: { createdAt?: number; fullConversationHeadersOnly?: { bubbleId?: string }[] };
      try {
        composer = JSON.parse(raw);
      } catch {
        continue;
      }
      const items: Item[] = [];
      const requests: Request[] = [];
      for (const h of composer.fullConversationHeadersOnly ?? []) {
        const b = text(`bubbleId:${id}:${h.bubbleId}`);
        if (!b) continue;
        let bubble: Bubble;
        try {
          bubble = JSON.parse(b);
        } catch {
          continue;
        }
        if (bubble.tokenCount?.inputTokens) requests.push({ at: items.length, context: bubble.tokenCount.inputTokens, output: bubble.tokenCount.outputTokens ?? 0 });
        if (bubble.type === 1) items.push({ kind: "user", chars: bubble.text?.length ?? 0 });
        else {
          if (bubble.text) items.push({ kind: "assistant", chars: bubble.text.length });
          const tool = bubble.toolFormerData;
          if (tool?.name) {
            items.push({ kind: "tool_call", tool: tool.name, chars: charsOf(tool.rawArgs) });
            items.push({ kind: "tool_result", tool: tool.name, chars: charsOf(tool.result) });
          }
        }
      }
      if (items.length === 0) continue;
      sessions.push({ agent: "cursor", id, file: globalDb, project, started: composer.createdAt ? new Date(composer.createdAt) : undefined, items, requests, ...(requests.length === 0 ? { estimatedOnly: true } : {}) });
      if (sessions.length >= limit) break;
    }
  } finally {
    db.close();
  }
  return sessions;
}
