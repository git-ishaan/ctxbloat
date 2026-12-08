import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lintRules, type RulesFile } from "../src/rules.js";
import { run, world } from "./helpers.js";

const rules = (path: string, text: string, agent: RulesFile["agent"] = "claude-code"): RulesFile => ({ path, agent, tokens: 0, sections: [], text });

test("SF1: repeated instructions across rules files, and contradictions, per agent", () => {
  const lint = lintRules([
    rules("CLAUDE.md", "# Style\n- Always use tabs for indentation in this repo.\n- Run the full test suite before every commit.\n```\nRun the full test suite before every commit.\n```\n- Use pnpm, never npm\n"),
    rules("docs/agents.md", "* Run the full test suite before every commit!\n- Never use tabs for indentation in this repo.\n- Avoid default exports in new modules\n"),
    rules("~/.claude/CLAUDE.md", "- use default exports in new modules\n"),
    // Codex loads its own files: the same line there isn't a duplicate for Claude Code.
    rules("AGENTS.md", "Run the full test suite before every commit.\n", "codex"),
  ]);
  assert.deepEqual(lint.duplicates.map((d) => [d.agent, d.places]), [["claude-code", ["CLAUDE.md:3", "docs/agents.md:1"]]], "code blocks and other agents don't count");
  assert.ok(lint.duplicates[0] && lint.duplicates[0].tokens > 0);
  assert.deepEqual(
    lint.conflicts.map((c) => [c.a.place, c.b.place]),
    [
      ["CLAUDE.md:2", "docs/agents.md:2"],
      ["~/.claude/CLAUDE.md:1", "docs/agents.md:3"],
    ],
  );
});

test("SF1: the report suggests removing duplicates and resolving conflicts", async () => {
  const w = world({ agents: ["claude"] });
  writeFileSync(join(w.project, "CLAUDE.md"), "- Never commit generated files to the repository.\n@docs/rules.md\n");
  mkdirSync(join(w.project, "docs"));
  writeFileSync(join(w.project, "docs", "rules.md"), "- Never commit generated files to the repository.\n- Always commit generated files to the repository.\n");
  const r = await run(w, ["--json"]);
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.waste.rulesLint.duplicates[0].places, ["CLAUDE.md:1", "docs/rules.md:1"]);
  assert.equal(report.waste.rulesLint.conflicts.length, 1);
  assert.ok(report.fixes.some((f: { id: string }) => f.id === "rules-duplicates"));
  assert.ok(report.fixes.some((f: { id: string }) => f.id === "rules-conflicts"));
  const details = await run(w, ["--details"]);
  assert.match(details.stdout, /Instructions loaded more than once/);
  assert.match(details.stdout, /Instructions that contradict each other/);
});

test("SF3: compactions, whether automatic, and what filled the context just before", async () => {
  const w = world({ agents: ["claude"] });
  const report = JSON.parse((await run(w, ["--json"])).stdout);
  assert.equal(report.compaction.sessions, 2);
  assert.equal(report.compaction.compacted, 1);
  assert.equal(report.compaction.compactions, 1);
  assert.equal(report.compaction.auto, 1);
  assert.ok(report.compaction.before.length > 0);
  const total = report.compaction.before.reduce((t: number, b: { share: number }) => t + b.share, 0);
  assert.ok(Math.abs(total - 100) < 1, `shares add up to 100%, got ${total}`);
  const text = (await run(w, [])).stdout;
  assert.match(text, /Compacted 1 of 2 sessions \(1 compaction, 1 automatic\)/);
  assert.match(text, /just before: /);
});

test("SF4: sessions lists ids; compare shows two sessions side by side", async () => {
  const w = world({ agents: ["claude", "codex"] });
  const list = await run(w, ["sessions"]);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /Claude Code +s1 /);
  assert.match(list.stdout, /Codex +c1 /);
  const cmp = await run(w, ["compare", "s1", "c1"]);
  assert.equal(cmp.code, 0, cmp.stderr);
  assert.match(cmp.stdout, /A {2}Claude Code s1/);
  assert.match(cmp.stdout, /B {2}Codex c1/);
  assert.match(cmp.stdout, /Fixed overhead +≈ [\d,]+ +≈ [\d,]+ +[+−][\d,]+ \([+−]\d+%\)/);
  assert.match(cmp.stdout, /Compactions +0 +0 +same/);
  const json = JSON.parse((await run(w, ["compare", "s1", "S2", "--json"])).stdout);
  assert.deepEqual([json.a.id, json.b.id, json.b.compactions], ["s1", "s2", 1]);
  const missing = await run(w, ["compare", "s1", "zz"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No session starts with "zz"/);
  const ambiguous = await run(w, ["compare", "s", "c1"]);
  assert.match(ambiguous.stderr, /"s" matches 2 sessions/);
  assert.equal((await run(w, ["compare", "s1"])).code, 2, "one id is a usage error");
});

test("F10: check sizes rules files and MCP servers per agent and enforces a budget, without sessions", async () => {
  const w = world({ agents: [] });
  writeFileSync(join(w.project, "CLAUDE.md"), `${"Keep functions small. ".repeat(200)}\n`);
  writeFileSync(join(w.project, ".mcp.json"), JSON.stringify({ mcpServers: { figma: { command: "figma-mcp" }, playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } } }));
  const r = await run(w, ["check", "--json"]);
  assert.equal(r.code, 0);
  const claude = JSON.parse(r.stdout).agents.find((a: { agent: string }) => a.agent === "claude-code");
  const pw = claude.items.find((i: { name: string }) => i.name === "playwright");
  assert.equal(pw.tokens, 5684, "from the weight table, matched by package");
  assert.equal(claude.items.find((i: { name: string }) => i.name === "figma").tokens, null);
  // figma, plus github and jira from the test world's ~/.claude.json.
  assert.equal(claude.unmeasured, 3);
  const over = await run(w, ["check", "--max-overhead", "3000"]);
  assert.equal(over.code, 1);
  assert.match(over.stdout, /Claude Code +≈ +[\d,]+ +OVER by [\d,]+/);
  assert.match(over.stdout, /3 MCP servers not measured: the total is a lower bound/);
  const ok = await run(w, ["check", "--max-overhead", "100000"]);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /Claude Code +≈ +[\d,]+ +ok/);
  assert.equal((await run(w, ["check", "--max-overhead", "lots"])).code, 2);
  assert.equal((await run(w, ["--max-overhead", "5"])).code, 2, "the flag belongs to check");
});

test("F10 locally: Claude Code servers use the sizes the newest session logged, including connectors no config lists", async () => {
  const w = world({ agents: ["claude"] });
  const claude = JSON.parse((await run(w, ["check", "--json"])).stdout).agents.find((a: { agent: string }) => a.agent === "claude-code");
  const github = claude.items.find((i: { name: string }) => i.name === "github");
  assert.ok(github.tokens > 0);
  assert.equal(github.source, "logged in your newest Claude Code session");
  assert.equal(claude.unmeasured, 0);
  const { checkConfig } = await import("../src/check.js");
  const r = checkConfig({ env: w.env, cwd: w.project, agents: ["claude-code"], logged: new Map([["github", 900], ["claude_ai_Docs", 4000]]) });
  const connector = r.agents[0]?.items.find((i) => i.name === "claude_ai_Docs");
  assert.deepEqual([connector?.tokens, connector?.source], [4000, "logged in your newest Claude Code session (plugin or connector)"]);
});

test("real-run fixes: rules notes only for project files; Codex note only with Codex sessions; <1% changes", async () => {
  const { inProject } = await import("../src/analyze.js");
  assert.equal(inProject("/repo/src/a.ts", "/repo"), true);
  assert.equal(inProject("src/a.ts", "/repo"), true);
  assert.equal(inProject("/tmp/scratch/zoom.png", "/repo"), false);
  const w = world({ agents: ["claude"] });
  mkdirSync(join(w.home, ".codex"), { recursive: true });
  writeFileSync(join(w.home, ".codex", "config.toml"), '[mcp_servers.linear]\ncommand = "npx"\n');
  const report = JSON.parse((await run(w, ["--json"])).stdout);
  assert.ok(!report.notes.some((n: string) => n.includes("Codex")), report.notes.join("; "));
  const { renderCompare } = await import("../src/report.js");
  const base = { agent: "claude-code" as const, id: "x", requests: 1, peakContext: 1, compactions: 0, overhead: { total: 10000, parts: [], estimated: true } };
  assert.match(renderCompare(base, { ...base, id: "y", overhead: { ...base.overhead, total: 9990 } }), /−10 \(<1%\)/);
});

test("Codex: a resumed rollout's replayed opening blocks aren't counted twice before the first request", async () => {
  const { readCodexSession } = await import("../src/sources/codex.js");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const block = (text: string) => JSON.stringify({ timestamp: "2026-11-05T09:00:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const agents = `<user_instructions>${"Keep it small. ".repeat(500)}</user_instructions>`;
  const lines = [
    JSON.stringify({ timestamp: "2026-11-05T09:00:00.000Z", type: "session_meta", payload: { id: "r1", cwd: "/p" } }),
    block(agents),
    block("<environment_context>cwd /p</environment_context>"),
    block("first prompt"),
    block(agents),
    block("<environment_context>cwd /p</environment_context>"),
    block("first prompt, resumed"),
    JSON.stringify({ timestamp: "2026-11-05T09:00:01.000Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 10 } } } }),
    block(agents),
  ];
  const file = join(mkdtempSync(join(tmpdir(), "ctxbloat-")), "rollout.jsonl");
  writeFileSync(file, `${lines.join("\n")}\n`);
  const s = readCodexSession(file);
  const kinds = s.items.map((i) => `${i.kind}:${i.label ?? ""}`);
  assert.deepEqual(kinds, ["attachment:user_instructions", "attachment:environment_context", "user:", "user:", "attachment:user_instructions"], "replays dropped before the first request only");
});
