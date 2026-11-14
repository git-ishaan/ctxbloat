import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Ajv } from "ajv";
import { probeServer } from "../src/probe.js";
import { readCursorSessions } from "../src/sources/cursor.js";
import { run, world } from "./helpers.js";

const FAKE = new URL("../../test/fixtures/fake-mcp.mjs", import.meta.url);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number) {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !alive(pid);
}

test("A8: --json validates against the schema", async () => {
  const w = world();
  const r = await run(w, ["--json"]);
  assert.equal(r.code, 0, r.stderr);
  const schema = JSON.parse(readFileSync(new URL("../../schema/report.schema.json", import.meta.url), "utf8"));
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
  const report = JSON.parse(r.stdout) as { latest: unknown };
  assert.ok(validate(report), JSON.stringify(validate.errors));
  assert.ok(report.latest);
});

test("A6: the HTML report is one offline file with a flame graph, a treemap and a table", async () => {
  const w = world({ agents: ["claude"] });
  const r = await run(w, ["--html", "--out-dir", w.home]);
  assert.equal(r.code, 0);
  const html = readFileSync(join(w.home, "ctxbloat-report.html"), "utf8");
  assert.ok(!/<script|<link|@import|url\(|src=/i.test(html));
  assert.ok(!/https?:\/\//.test(html));
  assert.match(html, /aria-label="Flame graph"/);
  assert.match(html, /aria-label="Treemap"/);
  assert.match(html, /<table>/);
  assert.match(html, /tabindex="0"/);
});

test("A4: the probe measures tools across pages and kills the server's whole process tree", async () => {
  const w = world({ agents: [] });
  const pidFile = join(w.home, "pid");
  const r = await probeServer({ agent: "claude-code", name: "fake", configuredIn: "x", scope: "project", command: process.execPath, args: [FAKE.pathname.replace(/^\/(\w:)/, "$1"), pidFile] });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.tools.map((t) => t.name), ["search", "get"]);
  assert.ok(r.tokens > 150);
  assert.ok(await gone(Number(readFileSync(pidFile, "utf8"))), "grandchild still running");
});

test("A4: a server that never answers is stopped after the timeout, tree included", async () => {
  const w = world({ agents: [] });
  const pidFile = join(w.home, "pid");
  const r = await probeServer({ agent: "codex", name: "slow", configuredIn: "x", scope: "user", command: process.execPath, args: [FAKE.pathname.replace(/^\/(\w:)/, "$1"), pidFile, "hang"] }, 1500);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /no answer within 1.5s/);
  assert.ok(existsSync(pidFile));
  assert.ok(await gone(Number(readFileSync(pidFile, "utf8"))));
});

test("A4: --probe-mcp lists every server before starting any", async () => {
  const w = world({ agents: ["claude"] });
  const order: string[] = [];
  const r = await (await import("../src/cli.js")).main(["--probe-mcp"], {
    stdout: (s) => order.push(s),
    stderr: () => {},
    cwd: w.project,
    env: w.env,
    isTTY: false,
    probe: async (s) => {
      order.push(`started ${s.name}`);
      return { server: s.name, agent: s.agent, ok: true, tools: [{ name: "t", tokens: 500 }], tokens: 500 };
    },
  });
  assert.equal(r, 0);
  const firstStart = order.findIndex((l) => l.startsWith("started"));
  const listed = order.slice(0, firstStart).join("\n");
  for (const name of ["github", "jira", "figma"]) assert.match(listed, new RegExp(`Claude Code: ${name}`));
});

test("Cursor: chats are read from its databases, read-only, as estimates", async () => {
  const w = world({ agents: [] });
  const { DatabaseSync } = await import("node:sqlite");
  const user = join(w.home, "cursor-user");
  const ws = join(user, "workspaceStorage", "abc");
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(user, "globalStorage"), { recursive: true });
  writeFileSync(join(ws, "workspace.json"), JSON.stringify({ folder: new URL(`file://${w.project.startsWith("/") ? "" : "/"}${w.project.replaceAll("\\", "/")}`).href }));
  const wdb = new DatabaseSync(join(ws, "state.vscdb"));
  wdb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
  wdb.prepare("INSERT INTO ItemTable VALUES (?, ?)").run("composer.composerData", JSON.stringify({ allComposers: [{ composerId: "k1" }] }));
  wdb.close();
  const gdb = new DatabaseSync(join(user, "globalStorage", "state.vscdb"));
  gdb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)");
  const put = gdb.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)");
  put.run("composerData:k1", JSON.stringify({ createdAt: 1762400000000, fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }] }));
  put.run("bubbleId:k1:b1", JSON.stringify({ type: 1, text: "q".repeat(300) }));
  put.run("bubbleId:k1:b2", JSON.stringify({ type: 2, text: "a".repeat(500), toolFormerData: { name: "read_file", rawArgs: "{}", result: "r".repeat(4000) } }));
  gdb.close();
  const sessions = readCursorSessions({ ...w.env, CURSOR_USER_DIR: user }, w.project, 5);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.estimatedOnly, true);
  assert.deepEqual(sessions[0]?.items.map((i) => i.kind), ["user", "assistant", "tool_call", "tool_result"]);
  const r = await run({ ...w, env: { ...w.env, CURSOR_USER_DIR: user } }, ["--agent", "cursor"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /1 Cursor session/);
  assert.match(r.stdout, /Cursor doesn't log token usage/);
});

test("usage errors exit 2", async () => {
  const w = world({ agents: ["claude"] });
  assert.equal((await run(w, ["--agent", "copilot"])).code, 2);
  assert.equal((await run(w, ["--sessions", "0"])).code, 2);
  assert.equal((await run(w, ["nope"])).code, 2);
  assert.equal((await run(w, ["--bogus"])).code, 2);
});
