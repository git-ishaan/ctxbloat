#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { main } from "./cli.js";

try {
  process.exitCode = await main(process.argv.slice(2), {
    stdout: (s) => process.stdout.write(`${s}\n`),
    stderr: (s) => process.stderr.write(`${s}\n`),
    cwd: process.cwd(),
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return /^y(es)?$/i.test((await rl.question(question)).trim());
      } finally {
        rl.close();
      }
    },
  });
} catch (err) {
  process.stderr.write(`ctxbloat crashed: ${(err as Error).stack ?? err}\nPlease report this at https://github.com/git-ishaan/ctxbloat/issues\n`);
  process.exitCode = 2;
}
