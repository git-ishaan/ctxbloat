import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { analyze, composition, sessionOverhead } from "../src/analyze.js";
import { rulesFiles } from "../src/rules.js";
import { commandLabel, readClaudeSession } from "../src/sources/claude.js";
import { findSessions } from "../src/sources/index.js";
import { run, world } from "./helpers.js";

test("A1: a run in the project folder finds that project's sessions for every agent", async () => {
  const w = world();
  const r = analyze({ cwd: w.project, env: w.env });
  assert.deepEqual(r.agents, [
    { agent: "claude-code", sessions: 2 },
    { agent: "codex", sessions: 1 },
    { agent: "gemini", sessions: 1 },
  ]);
  const cli = await run(w, []);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /2 Claude Code \+ 1 Codex \+ 1 Gemini CLI sessions/);
});

test("A1: a subfolder of a git repository finds the sessions recorded at the repository root", () => {
  const w = world({ agents: ["claude"] });
  execFileSync("git", ["init", "-q"], { cwd: w.project });
  const r = analyze({ cwd: join(w.project, "src"), env: w.env });
  assert.equal(r.project, w.project);
});

test("no sessions is a clear error, exit 2", async () => {
  const w = world({ agents: [] });
  const r = await run(w, []);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /No Claude Code, Codex, Gemini CLI, Cursor sessions found/);
});

test("A2: each session's composition sums to within 2% of the logged input tokens", () => {
  const w = world();
  const sessions = findSessions(w.env, w.project, ["claude-code", "codex", "gemini"], 20);
  assert.equal(sessions.length, 4);
  for (const s of sessions) {
    const c = composition(s, sessionOverhead(s, []));
    const sum = c.parts.reduce((t, p) => t + p.tokens, 0);
    const logged = s.requests.at(-1)?.context ?? 0;
    assert.ok(logged > 0);
    assert.ok(Math.abs(sum - logged) / logged <= 0.02, `${s.agent} ${s.id}: ${sum} vs ${logged}`);
  }
});

test("usage is counted once per message id, and subagent records are left out", () => {
  const w = world({ agents: ["claude"] });
  const s = findSessions(w.env, w.project, ["claude-code"], 5).find((x) => x.id === "s1");
  assert.ok(s);
  // 4 + 2 reads, 2 test runs, 1 MCP call, 1 final response.
  assert.equal(s.requests.length, 10);
  assert.ok(s.requests.every((r) => r.context < 99999));
  assert.equal(s.items.filter((i) => i.kind === "assistant").length, 2);
});

test("compaction: only items after the boundary count toward the last request", () => {
  const w = world({ agents: ["claude"] });
  const s = findSessions(w.env, w.project, ["claude-code"], 5).find((x) => x.id === "s2");
  assert.ok(s?.compactions?.length === 1);
  const c = composition(s, sessionOverhead(s, []));
  assert.ok(c.parts.some((p) => p.name === "Compaction summary"));
  assert.ok(!c.parts.some((p) => p.name === "File reads"));
});

test("fixed overhead comes from the logged request shape, split by source, per MCP server", () => {
  const w = world({ agents: ["claude"] });
  const r = analyze({ cwd: w.project, env: w.env });
  const names = r.overhead.parts.map((p) => p.name);
  assert.deepEqual(names, ["System prompt", "Built-in tools", "MCP tool definitions"]);
  const mcp = r.overhead.parts.find((p) => p.name === "MCP tool definitions");
  assert.deepEqual(mcp?.children?.map((c) => c.name), ["jira", "figma", "github"]);
  // The first request held overhead plus the first user message.
  const first = readClaudeSession(findSessions(w.env, w.project, ["claude-code"], 1)[0]?.file as string).requests[0];
  assert.ok(first && r.overhead.total < first.context && r.overhead.total > first.context * 0.9);
});

test("Codex: base and developer instructions are measured, the rest is built-in and other", () => {
  const w = world({ agents: ["codex"] });
  const r = analyze({ cwd: w.project, env: w.env, agents: ["codex"] });
  assert.equal(r.overhead.parts[0]?.name, "System prompt");
  assert.ok((r.overhead.parts[0]?.tokens ?? 0) >= Math.ceil(8000 / 3.6) - 1);
});

test("A5: the repeated-read detector finds every seeded repeat and nothing else", () => {
  const w = world();
  const r = analyze({ cwd: w.project, env: w.env });
  const files = r.waste.repeatedReads.map((x) => x.file).sort();
  // Claude Code reads with absolute paths (4× and 3×), Codex with `cat src/types.ts` (3×). util.ts and api.ts are read 2×.
  // Absolute and relative paths to the same file are one file: (4 + 3 + 3) / 3 sessions.
  assert.deepEqual(files, ["src/types.ts"]);
  assert.deepEqual([r.waste.repeatedReads[0]?.perSession, r.waste.repeatedReads[0]?.sessions], [3.3, 3]);
});

test("noisy commands are found by their last real step", () => {
  const w = world({ agents: ["claude"] });
  const r = analyze({ cwd: w.project, env: w.env });
  assert.deepEqual(r.waste.noisyCommands.map((c) => [c.command, c.runs]), [["npm test", 4]]);
  assert.ok((r.waste.noisyCommands[0]?.avgTokens ?? 0) >= 10000);
  assert.equal(commandLabel("cd /x && npm ci && npm test -- --silent 2>&1 | tail -50"), "npm test");
  assert.equal(commandLabel("FOO=1 pytest -q tests/"), "pytest");
  assert.equal(commandLabel("mkdir -p out && cat big.log"), "cat");
});

test("unused MCP servers per agent; github (Claude Code) and linear (Codex) were called; disabled ones are skipped", () => {
  const w = world();
  const r = analyze({ cwd: w.project, env: w.env });
  assert.deepEqual(r.waste.unusedServers.map((u) => `${u.agent}:${u.server}`).sort(), ["claude-code:figma", "claude-code:jira", "codex:notion"]);
  const jira = r.waste.unusedServers.find((u) => u.server === "jira");
  assert.ok((jira?.tokens ?? 0) > 2000);
});

test("A7: every fix shows estimated savings and whether it's automatic or a suggestion", async () => {
  const w = world();
  const r = analyze({ cwd: w.project, env: w.env });
  assert.ok(r.fixes.length >= 3);
  for (const f of r.fixes) {
    assert.ok(f.kind === "automatic" || f.kind === "suggestion");
    assert.ok(Number.isInteger(f.savesPerTurn) && f.savesPerTurn >= 0);
  }
  assert.equal(r.fixes.find((f) => f.id === "unused-mcp-claude-code")?.kind, "automatic");
  assert.equal(r.fixes.find((f) => f.id === "unused-mcp-codex")?.kind, "suggestion");
  assert.equal(r.fixes[0]?.id, "unused-mcp-claude-code");
  const cli = await run(w, ["fix"]);
  assert.equal(cli.code, 0);
  assert.match(cli.stdout, /1\. \[automatic\] Disable unused MCP servers for Claude Code: jira, figma \(saves ≈ [\d,]+ tokens per turn\)/);
  assert.match(cli.stdout, /\[suggestion\] Make "npm test" quieter/);
  assert.match(cli.stdout, /ctxbloat fix --apply would change:/);
});

test("rules files: CLAUDE.md and its @imports are measured; an oversized one gets a split suggestion", () => {
  const w = world({ agents: ["claude"] });
  mkdirSync(join(w.project, "docs"));
  writeFileSync(join(w.project, "CLAUDE.md"), `# Project\nshort\n\n## Deployment\n${"deploy steps\n".repeat(900)}\n## Style\n${"style rule\n".repeat(300)}@docs/extra.md\n`);
  writeFileSync(join(w.project, "docs", "extra.md"), "imported\n".repeat(50));
  const files = rulesFiles(w.env, w.project, ["claude-code"]);
  assert.deepEqual(files.map((f) => f.path.slice(w.project.length + 1).replaceAll("\\", "/")), ["CLAUDE.md", "docs/extra.md"]);
  const r = analyze({ cwd: w.project, env: w.env, agents: ["claude-code"] });
  assert.ok(r.overhead.parts.some((p) => p.name === "Rules files"));
  const fix = r.fixes.find((f) => f.id.startsWith("rules-"));
  assert.match(fix?.title ?? "", /Split CLAUDE\.md: move 'Deployment' and 'Style'/);
});

test("terminal output marks estimates with ≈ and stays within the design", async () => {
  const w = world({ agents: ["claude"] });
  const r = await run(w, ["--details"]);
  assert.match(r.stdout, /Context before your first message {3}≈ [\d,]+ tokens/);
  assert.match(r.stdout, /MCP tool definitions +≈ +[\d,]+ +\(3 servers; 2 never used\)/);
  assert.match(r.stdout, /File reads +[\d.]+%/);
  assert.ok(!/(.)\1{199}/.test(r.stdout), "no tool result content is printed");
});
