import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { encodeProject } from "../src/sources/claude.js";
import { FIXTURES, run, world } from "./helpers.js";

const claudeJson = (home: string) => join(home, ".claude.json");

test("A9: fix --apply backs up, disables per project, and undo restores every file exactly", async () => {
  const w = world({ agents: ["claude"] });
  const before = readFileSync(claudeJson(w.home), "utf8");
  const r = await run(w, ["fix", "--apply", "--yes"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Will change:/);
  assert.match(r.stdout, /\+ "jira"/);
  assert.match(r.stdout, /settings\.local\.json \(new file\)/);
  const after = JSON.parse(readFileSync(claudeJson(w.home), "utf8"));
  assert.deepEqual(after.projects[w.project].disabledMcpServers, ["jira"]);
  assert.deepEqual(after.projects[w.project].allowedTools, []);
  assert.equal(after.numStartups, 3);
  const local = JSON.parse(readFileSync(join(w.project, ".claude", "settings.local.json"), "utf8"));
  assert.deepEqual(local.disabledMcpjsonServers, ["figma"]);
  assert.equal(readdirSync(join(w.home, ".ctxbloat", "backups")).length, 1);

  // Applied servers are no longer reported, so a second run has no automatic fix.
  const again = await run(w, ["fix", "--apply", "--yes"]);
  assert.equal(again.code, 1);

  const u = await run(w, ["undo"]);
  assert.equal(u.code, 0, u.stderr);
  assert.match(u.stdout, /restored exactly/);
  assert.match(u.stdout, /removed \(it didn't exist before\)/);
  assert.equal(readFileSync(claudeJson(w.home), "utf8"), before);
  assert.equal(existsSync(join(w.project, ".claude", "settings.local.json")), false);
  assert.equal((await run(w, ["undo"])).code, 2);
});

test("undo after the agent rewrote the file removes only ctxbloat's entries; --exact restores the backup", async () => {
  const w = world({ agents: ["claude"] });
  await run(w, ["fix", "--apply", "--yes"]);
  const changed = JSON.parse(readFileSync(claudeJson(w.home), "utf8"));
  changed.numStartups = 4;
  changed.projects[w.project].disabledMcpServers.push("github");
  writeFileSync(claudeJson(w.home), `${JSON.stringify(changed, null, 2)}\n`);
  const u = await run(w, ["undo"]);
  assert.match(u.stdout, /removed only ctxbloat's entries/);
  const now = JSON.parse(readFileSync(claudeJson(w.home), "utf8"));
  assert.equal(now.numStartups, 4);
  assert.deepEqual(now.projects[w.project].disabledMcpServers, ["github"]);

  const w2 = world({ agents: ["claude"] });
  const before = readFileSync(claudeJson(w2.home), "utf8");
  await run(w2, ["fix", "--apply", "--yes"]);
  writeFileSync(claudeJson(w2.home), "{}\n");
  await run(w2, ["undo", "--exact"]);
  assert.equal(readFileSync(claudeJson(w2.home), "utf8"), before);
});

test("fix --apply asks first; no answer or a non-terminal changes nothing", async () => {
  const w = world({ agents: ["claude"] });
  const before = readFileSync(claudeJson(w.home), "utf8");
  const no = await run(w, ["fix", "--apply"], { isTTY: true, confirm: async () => false });
  assert.equal(no.code, 1);
  assert.match(no.stdout, /Nothing changed/);
  const pipe = await run(w, ["fix", "--apply"]);
  assert.equal(pipe.code, 2);
  assert.match(pipe.stderr, /Add --yes/);
  assert.equal(readFileSync(claudeJson(w.home), "utf8"), before);
  const yes = await run(w, ["fix", "--apply"], { isTTY: true, confirm: async () => true });
  assert.equal(yes.code, 0);
});

test("compare and the card: before/after once a session starts after the fix (A10: aggregates only)", async () => {
  const w = world({ agents: ["claude"] });
  assert.equal((await run(w, ["compare"])).code, 1);
  await run(w, ["fix", "--apply", "--yes"]);
  const waiting = await run(w, ["compare"]);
  assert.equal(waiting.code, 1);
  assert.match(waiting.stderr, /Start a new agent session/);

  // A new session without the jira and figma tool definitions.
  const s = readFileSync(new URL("claude-1.jsonl", FIXTURES), "utf8")
    .replaceAll("__PROJECT__", w.project.replaceAll("\\", "\\\\"))
    .split("\n")
    .map((line) => {
      if (!line.includes("api-request-shape")) return line.replace(/2026-11-01T10:00:00\.000Z/g, new Date(Date.now() + 60_000).toISOString()).replaceAll('"s1"', '"s3"');
      const r = JSON.parse(line);
      r.shape.tools = r.shape.tools.filter((t: { name: string }) => !/jira|figma/.test(t.name));
      return JSON.stringify(r);
    })
    .join("\n");
  writeFileSync(join(w.home, ".claude", "projects", encodeProject(w.project), "s3.jsonl"), s);
  const c = await run(w, ["compare"]);
  assert.equal(c.code, 0, c.stderr);
  const m = /before the fix +≈ ([\d,]+).*\n +now +≈ ([\d,]+)/s.exec(c.stdout);
  assert.ok(m);
  const [b, a] = [Number(m[1]?.replaceAll(",", "")), Number(m[2]?.replaceAll(",", ""))];
  assert.ok(a < b, `${a} < ${b}`);

  const card = await run(w, ["card", "--out-dir", w.home]);
  assert.equal(card.code, 0);
  const svg = readFileSync(join(w.home, "ctxbloat-card.svg"), "utf8");
  assert.match(svg, /→/);
  for (const secret of [w.project, "jira", "figma", "github", "types.ts", "npm test"]) assert.ok(!svg.includes(secret), secret);
  const texts = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((x) => x[1]);
  for (const t of texts) assert.match(t ?? "", /^(Context overhead: [\d,]+ → [\d,]+ tokens|\d+% less before the first message · measured with ctxbloat|(Before|After) ≈ [\d,]+|npx ctxbloat)$/);
});
