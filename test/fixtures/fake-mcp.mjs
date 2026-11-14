// A stdio MCP server for the probe tests. It starts a long-lived child (to check the whole tree is killed) and writes
// that child's pid to the file named by its first argument. "hang" as second argument: never answer.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
writeFileSync(process.argv[2], String(child.pid));
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
if (process.argv[3] !== "hang") {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
    if (m.method === "tools/list" && !m.params?.cursor) send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "search", description: "Search things. ".repeat(40), inputSchema: { type: "object", properties: { q: { type: "string" } } } }], nextCursor: "2" } });
    if (m.method === "tools/list" && m.params?.cursor) send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "get", description: "Get one thing.", inputSchema: { type: "object" } }] } });
  });
}
