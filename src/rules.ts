import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Agent, RulesLint } from "./model.js";
import { estimateTokens } from "./tokens.js";

export interface RulesFile {
  path: string;
  agent: Agent;
  tokens: number;
  sections: { heading: string; tokens: number }[];
  text: string;
}

/** Rules files each agent loads for a project: CLAUDE.md (with @imports), AGENTS.md, GEMINI.md, Cursor rules. */
export function rulesFiles(env: NodeJS.ProcessEnv, project: string, agents: Agent[]): RulesFile[] {
  const home = env.HOME || homedir();
  const out: RulesFile[] = [];
  const add = (agent: Agent, path: string, follow: boolean) => {
    if (!existsSync(path) || out.some((r) => r.path === path)) return;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }
    out.push({ path, agent, tokens: estimateTokens(text.length), sections: sections(text), text });
    // CLAUDE.md can import other files with "@path" lines; they're loaded too.
    if (follow) for (const m of text.matchAll(/^@([^\s]+)\s*$/gm)) {
      const target = (m[1] as string).replace(/^~(?=\/)/, home);
      add(agent, isAbsolute(target) ? target : resolve(dirname(path), target), true);
    }
  };
  if (agents.includes("claude-code")) {
    add("claude-code", join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "CLAUDE.md"), true);
    // Every CLAUDE.md from the project up to the root of the filesystem is loaded at start.
    for (let dir = project; ; dir = dirname(dir)) {
      add("claude-code", join(dir, "CLAUDE.md"), true);
      add("claude-code", join(dir, ".claude", "CLAUDE.md"), true);
      if (dirname(dir) === dir || dir === home) break;
    }
  }
  if (agents.includes("codex")) {
    add("codex", join(env.CODEX_HOME || join(home, ".codex"), "AGENTS.md"), false);
    add("codex", join(project, "AGENTS.md"), false);
  }
  if (agents.includes("gemini")) {
    add("gemini", join(home, ".gemini", "GEMINI.md"), false);
    add("gemini", join(project, "GEMINI.md"), false);
  }
  if (agents.includes("cursor")) {
    const dir = join(project, ".cursor", "rules");
    if (existsSync(dir)) for (const f of readdirSync(dir).filter((f) => /\.mdc?$/.test(f))) add("cursor", join(dir, f), false);
    add("cursor", join(project, ".cursorrules"), false);
  }
  return out;
}

/** Token size per Markdown heading, for "move this section out" suggestions. */
function sections(text: string): { heading: string; tokens: number }[] {
  const out: { heading: string; tokens: number }[] = [];
  let heading = "(top)";
  let chars = 0;
  for (const line of text.split("\n")) {
    const h = /^#{1,3}\s+(.+?)\s*#*$/.exec(line);
    if (h) {
      if (chars > 0) out.push({ heading, tokens: estimateTokens(chars) });
      heading = (h[1] as string).slice(0, 80);
      chars = 0;
    }
    chars += line.length + 1;
  }
  if (chars > 0) out.push({ heading, tokens: estimateTokens(chars) });
  return out.sort((a, b) => b.tokens - a.tokens);
}

/** A rules line reduced to its words: no list markers, emphasis, code ticks or end punctuation; lower case. */
const normalize = (line: string) =>
  line
    .replace(/^\s*(?:[-*+>]|\d+[.)])\s+/, "")
    .replace(/[`*_]/g, "")
    .replace(/[.!;:,\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const NEGATIVE = /^(?:never|don't|do not|dont|must not|should not|shouldn't)\s+(.+)$/;
const AVOID = /^avoid\s+(.+)$/;
const POSITIVE = /^(?:always|must|should)\s+(.+)$/;
/** The instruction's object, up to the first clause break: "never use tabs, use spaces" → "use tabs". */
const object = (s: string) => (s.split(/\s*(?:[,;:(—]| - | because | unless | except | when | if )/)[0] ?? "").trim();

/**
 * SF1: lines an agent loads more than once across its rules files (each extra copy is paid on every request), and
 * pairs that say opposite things ("Always use tabs" / "Never use tabs"). Conservative on purpose: duplicates must
 * match word for word after normalizing, and a conflict needs the same instruction with "never", "don't" or "avoid"
 * on one side. Code blocks, headings and tables are skipped.
 */
export function lintRules(rules: RulesFile[], label: (path: string) => string = (p) => p): RulesLint {
  const lint: RulesLint = { duplicates: [], conflicts: [] };
  const agents = [...new Set(rules.map((r) => r.agent))];
  for (const agent of agents) {
    const seen = new Map<string, { text: string; places: string[] }>();
    const directives: { polarity: 1 | -1; object: string; place: string; text: string }[] = [];
    for (const r of rules.filter((x) => x.agent === agent)) {
      let fence = false;
      r.text.split("\n").forEach((raw, i) => {
        if (/^\s*(```|~~~)/.test(raw)) fence = !fence;
        if (fence || /^\s*(#|\||```|~~~|@)/.test(raw)) return;
        const norm = normalize(raw);
        if (norm.length < 20) return;
        const place = `${label(r.path)}:${i + 1}`;
        const text = raw.trim().slice(0, 160);
        const g = seen.get(norm) ?? { text, places: [] };
        g.places.push(place);
        seen.set(norm, g);
        const neg = NEGATIVE.exec(norm);
        const avoid = AVOID.exec(norm);
        const pos = POSITIVE.exec(norm);
        if (neg) directives.push({ polarity: -1, object: object(neg[1] as string), place, text });
        else if (avoid) directives.push({ polarity: -1, object: `use ${object(avoid[1] as string)}`, place, text });
        else {
          const o = object(pos ? (pos[1] as string) : norm);
          if (o.split(" ").length <= 8) directives.push({ polarity: 1, object: o, place, text });
        }
      });
    }
    for (const [norm, g] of seen) if (g.places.length > 1) lint.duplicates.push({ agent, text: g.text, tokens: estimateTokens(norm.length + 1) * (g.places.length - 1), places: g.places });
    // One entry per contradicted instruction, even when its opposite is repeated in several places.
    const reported = new Set<string>();
    for (const n of directives.filter((d) => d.polarity === -1 && d.object.split(" ").length >= 2)) {
      const p = directives.find((d) => d.polarity === 1 && d.object === n.object);
      if (!p || reported.has(n.object)) continue;
      reported.add(n.object);
      lint.conflicts.push({ agent, a: { place: p.place, text: p.text }, b: { place: n.place, text: n.text } });
    }
  }
  lint.duplicates.sort((a, b) => b.tokens - a.tokens);
  return lint;
}
