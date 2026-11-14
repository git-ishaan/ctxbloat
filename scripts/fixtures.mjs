// Writes the synthetic fixtures in test/fixtures. They follow the record layouts confirmed in Phase 0
// (docs/phase0.md) with made-up content; "__PROJECT__" is replaced by the test's project folder.
// Usage numbers are set to 1.25× the text-size estimate, close to what real sessions showed.
import { writeFileSync } from "node:fs";

const out = new URL("../test/fixtures/", import.meta.url);
const P = "__PROJECT__";
const est = (chars, dense) => Math.ceil(chars / (dense ? 3.1 : 3.6));
const text = (n, c = "x") => c.repeat(n);

function claude(id, { reads, extraRead, test, compact }) {
  const lines = [];
  let ctx = 0;
  let n = 0;
  const shape = {
    system: [{ type: "text", text: text(7200, "s") }],
    tools: [
      { name: "Read", description: text(2000, "r"), input_schema: { type: "object" } },
      { name: "Bash", description: text(3000, "b"), input_schema: { type: "object" } },
      { name: "mcp__github__get_issue", description: text(4000, "g"), input_schema: { type: "object" } },
      { name: "mcp__jira__search", description: text(9000, "j"), input_schema: { type: "object" } },
      { name: "mcp__figma__get_file", description: text(6000, "f"), input_schema: { type: "object" } },
    ],
  };
  ctx += est(7200) + shape.tools.reduce((t, x) => t + est(JSON.stringify({ name: x.name, description: x.description, input_schema: x.input_schema }).length, true), 0);
  const overhead = ctx;
  const base = { sessionId: id, cwd: P, timestamp: `2026-11-0${id.at(-1)}T10:00:00.000Z` };
  lines.push({ type: "api-request-shape", shape });
  lines.push({ ...base, type: "user", message: { role: "user", content: text(400, "u") } });
  ctx += est(400);
  const call = (name, input, result) => {
    const tid = `toolu_${id}_${n}`;
    const usage = { input_tokens: 5, cache_read_input_tokens: Math.round(ctx * 1.25) - 5, cache_creation_input_tokens: 0, output_tokens: 50 };
    lines.push({ ...base, type: "assistant", message: { id: `msg_${id}_${n++}`, role: "assistant", content: [{ type: "tool_use", id: tid, name, input }], usage } });
    ctx += est(JSON.stringify(input).length + name.length, true);
    lines.push({ ...base, type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: tid, content: result }] } });
    ctx += est(result.length, true);
  };
  for (let i = 0; i < reads; i++) call("Read", { file_path: `${P}/src/types.ts` }, text(6000, "t"));
  for (let i = 0; i < 2; i++) call("Read", { file_path: `${P}/src/${extraRead}` }, text(3000, "o"));
  for (let i = 0; i < test; i++) call("Bash", { command: `cd ${P} && npm test 2>&1 | tail -200` }, text(40000, "n"));
  call("mcp__github__get_issue", { number: 12 }, text(1500, "i"));
  lines.push({ ...base, type: "assistant", isSidechain: true, message: { id: `msg_side_${id}`, role: "assistant", content: [{ type: "text", text: text(90000) }], usage: { input_tokens: 99999, output_tokens: 1 } } });
  if (compact) {
    lines.push({ ...base, type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: Math.round(ctx * 1.25) } });
    lines.push({ ...base, type: "user", isCompactSummary: true, message: { role: "user", content: text(5000, "c") } });
    ctx = overhead + est(5000);
  }
  const usage = { input_tokens: 10, cache_read_input_tokens: Math.round(ctx * 1.25) - 10, cache_creation_input_tokens: 0, output_tokens: 80 };
  lines.push({ ...base, type: "assistant", message: { id: `msg_${id}_end`, role: "assistant", content: [{ type: "text", text: text(800, "a") }], usage } });
  // A response split over two records shares one message id: its usage must count once.
  lines.push({ ...base, type: "assistant", message: { id: `msg_${id}_end`, role: "assistant", content: [{ type: "text", text: text(10, "a") }], usage } });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

writeFileSync(new URL("claude-1.jsonl", out), claude("s1", { reads: 4, extraRead: "util.ts", test: 2, compact: false }));
writeFileSync(new URL("claude-2.jsonl", out), claude("s2", { reads: 3, extraRead: "api.ts", test: 2, compact: true }));

// Codex: shell reads through `cat`, token_count after each response, one MCP call to "linear".
const codex = [];
let ctx = est(6000) + est(2000);
const ts = "2026-11-05T09:00:00.000Z";
codex.push({ timestamp: ts, type: "session_meta", payload: { id: "c1", cwd: P, cli_version: "0.80.0", base_instructions: { text: text(6000, "B") } } });
codex.push({ timestamp: ts, type: "turn_context", payload: { cwd: P, model: "gpt-5", developer_instructions: text(2000, "D") } });
codex.push({ timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: text(300, "q") }] } });
ctx += est(300);
for (let i = 0; i < 3; i++) {
  const args = JSON.stringify({ command: ["bash", "-lc", "cat src/types.ts"] });
  codex.push({ timestamp: ts, type: "response_item", payload: { type: "function_call", name: "shell", arguments: args, call_id: `call_${i}` } });
  codex.push({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: Math.round(ctx * 1.25), cached_input_tokens: 0, output_tokens: 30 } } } });
  ctx += est(args.length + 5);
  codex.push({ timestamp: ts, type: "response_item", payload: { type: "function_call_output", call_id: `call_${i}`, output: text(5000, "T") } });
  ctx += est(5000);
}
codex.push({ timestamp: ts, type: "event_msg", payload: { type: "mcp_tool_call_end", invocation: { server: "linear", tool: "list_issues", arguments: {} } } });
codex.push({ timestamp: ts, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: text(600, "A") }] } });
codex.push({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: Math.round(ctx * 1.25), cached_input_tokens: 0, output_tokens: 90 } } } });
writeFileSync(new URL("codex-rollout.jsonl", out), codex.map((l) => JSON.stringify(l)).join("\n") + "\n");

// Gemini CLI: one chat; tokens.input on each model message.
const gemini = {
  sessionId: "g1",
  projectHash: "__HASH__",
  startTime: "2026-11-06T08:00:00.000Z",
  lastUpdated: "2026-11-06T08:10:00.000Z",
  messages: [
    { id: "1", timestamp: "2026-11-06T08:00:00.000Z", type: "user", content: text(200, "q") },
    { id: "2", timestamp: "2026-11-06T08:00:05.000Z", type: "gemini", content: text(100, "a"), tokens: { input: 9000, output: 40, cached: 0, thoughts: 0, tool: 0, total: 9040 }, toolCalls: [{ id: "t1", name: "read_file", args: { absolute_path: `${P}/README.md` }, result: [{ functionResponse: { response: { output: text(4000, "R") } } }], status: "success" }] },
    { id: "3", timestamp: "2026-11-06T08:00:09.000Z", type: "gemini", content: text(300, "a"), tokens: { input: 10400, output: 60, cached: 0, thoughts: 0, tool: 0, total: 10460 } },
  ],
};
writeFileSync(new URL("gemini-chat.json", out), `${JSON.stringify(gemini, null, 2)}\n`);
