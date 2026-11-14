import { shortPath } from "./analyze.js";
import { AGENT_LABELS, type Part, type Report } from "./model.js";

const n = (x: number) => Math.round(x).toLocaleString("en-US");
const pad = (s: string, w: number) => (s.length >= w ? s : s + " ".repeat(w - s.length));
const lpad = (s: string, w: number) => (s.length >= w ? s : " ".repeat(w - s.length) + s);
const home = (p: string) => (process.env.HOME && p.startsWith(process.env.HOME) ? `~${p.slice(process.env.HOME.length)}` : p);
const rel = (p: string, project: string) => (shortPath(p, project) === p ? home(p) : shortPath(p, project));

export function renderTerminal(r: Report, opts: { details?: boolean } = {}): string {
  const out: string[] = [];
  const agents = r.agents.map((a) => `${a.sessions} ${AGENT_LABELS[a.agent]}`).join(" + ");
  out.push(`ctxbloat · last ${agents} session${r.agents.reduce((t, a) => t + a.sessions, 0) === 1 ? "" : "s"} in ${home(r.project)}`, "");
  out.push(`  Context before your first message   ≈ ${n(r.overhead.total)} tokens`);
  const unused = new Set(r.waste.unusedServers.map((u) => u.server));
  for (const p of r.overhead.parts) {
    let note = "";
    if (p.name === "MCP tool definitions" && p.children) {
      const never = p.children.filter((c) => unused.has(c.name)).length;
      note = `   (${p.children.length} server${p.children.length === 1 ? "" : "s"}${never > 0 ? `; ${never} never used` : ""})`;
    }
    out.push(`    ${pad(p.name, 26)} ≈ ${lpad(n(p.tokens), 7)}${note}`);
  }
  if (opts.details) out.push(`    how: ${r.overhead.source}`);

  if (r.during.length > 0) {
    out.push("", "  During sessions (average share of the context at the end of a session)");
    for (const d of r.during.slice(0, opts.details ? 10 : 5)) {
      let note = "";
      if (d.name === "File reads" && r.waste.repeatedReads[0]) note = `${rel(r.waste.repeatedReads[0].file, r.project)} read ${r.waste.repeatedReads[0].perSession}× per session`;
      else if (d.name === "Command output" && r.waste.noisyCommands[0]) note = `${r.waste.noisyCommands[0].command} output avg ≈ ${n(r.waste.noisyCommands[0].avgTokens)} tokens`;
      else if (d.top[0]) note = `biggest: ${rel(d.top[0].name, r.project).slice(0, 50)}`;
      out.push(`    ${pad(d.name, 26)} ${lpad(`${d.share}%`, 6)}   ${note}`);
    }
    out.push(`    Peak context ≈ ${n(r.averages.peakContext)} tokens over ${n(r.averages.requests)} requests per session`);
  }

  if (r.fixes.length > 0) {
    out.push("", `  ${pad("Top fixes", 60)} saves`);
    r.fixes.slice(0, opts.details ? r.fixes.length : 3).forEach((f, i) => {
      const saves = f.savesPerTurn > 0 ? `≈ ${n(f.savesPerTurn)} ${f.savesPer === "turn" ? "per turn" : "per run"}` : "";
      out.push(`  ${i + 1}  ${pad(f.title.length > 56 ? `${f.title.slice(0, 55)}…` : f.title, 58)} ${saves}`);
      out.push(`     ${f.kind === "automatic" ? "automatic (ctxbloat fix --apply)" : "suggestion"}${opts.details ? ` · ${f.detail}` : ""}`);
    });
  } else out.push("", "  No fixes found: this setup is already lean.");

  if (opts.details) {
    const w = r.waste;
    if (w.unusedServers.length > 0) {
      out.push("", "  MCP servers never called here");
      for (const u of w.unusedServers) out.push(`    ${pad(u.server, 24)} ${AGENT_LABELS[u.agent]}, ${home(u.configuredIn)}${u.tokens > 0 ? `, ≈ ${n(u.tokens)} tokens` : ""}`);
    }
    if (w.repeatedReads.length > 0) {
      out.push("", "  Files read 3+ times in a session");
      for (const x of w.repeatedReads.slice(0, 10)) out.push(`    ${pad(rel(x.file, r.project), 50)} ${x.perSession}× per session in ${x.sessions}`);
    }
    if (w.noisyCommands.length > 0) {
      out.push("", "  Commands with big output");
      for (const c of w.noisyCommands.slice(0, 10)) out.push(`    ${pad(c.command, 30)} ≈ ${n(c.avgTokens)} tokens avg over ${c.runs} runs`);
    }
    for (const rf of w.rulesFiles) {
      out.push("", `  ${rel(rf.path, r.project)}  ≈ ${n(rf.tokens)} tokens`);
      for (const s of rf.sections) out.push(`    ${pad(s.heading.slice(0, 48), 50)} ≈ ${n(s.tokens)}`);
    }
    out.push("", "  ≈ marks estimates. Totals come from the usage your agent logged; how they split across sources is estimated from text size.");
  }
  for (const note of r.notes) out.push("", `  note: ${note}`);
  out.push("", "  ctxbloat fix        preview and apply fixes", "  ctxbloat --html     open the flame graph and treemap", "");
  return out.join("\n");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const PALETTE = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#76b7b2", "#edc948", "#b07aa1", "#9c755f", "#bab0ac", "#ff9da7"];

interface Node {
  name: string;
  tokens: number;
  children: Node[];
}

const tree = (parts: Part[]): Node[] => parts.filter((p) => p.tokens > 0).map((p) => ({ name: p.name, tokens: p.tokens, children: tree(p.children ?? []) }));

/** Icicle-style flame graph: one row per depth, widths proportional to tokens. Each box is focusable with a label. */
function flame(root: Node[], total: number, width: number): string {
  const rowH = 26;
  const rects: string[] = [];
  let depthMax = 0;
  // Children are scaled against their parent, so a parent whose list was cut to its biggest items keeps a gap.
  const draw = (nodes: Node[], x: number, w: number, depth: number, color: string | undefined, parent: number) => {
    const sum = nodes.reduce((t, c) => t + c.tokens, 0);
    let cx = x;
    nodes.forEach((c, i) => {
      const cw = (c.tokens / Math.max(sum, parent, 1)) * w;
      const fill = color ?? (PALETTE[i % PALETTE.length] as string);
      depthMax = Math.max(depthMax, depth);
      const label = `${c.name}: ≈ ${n(c.tokens)} tokens (${((c.tokens / total) * 100).toFixed(1)}%)`;
      rects.push(`<g tabindex="0" role="img" aria-label="${esc(label)}"><title>${esc(label)}</title><rect x="${cx.toFixed(1)}" y="${depth * rowH}" width="${Math.max(0, cw - 1).toFixed(1)}" height="${rowH - 2}" fill="${fill}" opacity="${1 - depth * 0.18}"/>${cw > 60 ? `<text x="${(cx + 4).toFixed(1)}" y="${depth * rowH + 17}">${esc(c.name.length * 7 > cw - 8 ? `${c.name.slice(0, Math.max(1, Math.floor((cw - 8) / 7) - 1))}…` : c.name)}</text>` : ""}</g>`);
      draw(c.children, cx, cw, depth + 1, fill, c.tokens);
      cx += cw;
    });
  };
  draw(root, 0, width, 0, undefined, total);
  return `<svg class="chart" viewBox="0 0 ${width} ${(depthMax + 1) * rowH}" role="group" aria-label="Flame graph">${rects.join("")}</svg>`;
}

/** Squarified treemap of the top level and its children. */
function treemap(root: Node[], width: number, height: number): string {
  const rects: string[] = [];
  const layout = (nodes: Node[], x: number, y: number, w: number, h: number, depth: number, color?: string) => {
    const items = nodes.filter((c) => c.tokens > 0).sort((a, b) => b.tokens - a.tokens);
    const total = items.reduce((t, c) => t + c.tokens, 0);
    if (total === 0 || w < 2 || h < 2) return;
    let rest = items.map((c, i) => ({ c, area: (c.tokens / total) * w * h, color: color ?? (PALETTE[i % PALETTE.length] as string) }));
    while (rest.length > 0) {
      const short = Math.min(w, h);
      let row = [rest[0] as (typeof rest)[number]];
      const worst = (r: typeof row) => {
        const s = r.reduce((t, x) => t + x.area, 0);
        return Math.max(...r.map((x) => Math.max((short * short * x.area) / (s * s), (s * s) / (short * short * x.area))));
      };
      for (let i = 1; i < rest.length; i++) {
        const next = [...row, rest[i] as (typeof rest)[number]];
        if (worst(next) > worst(row)) break;
        row = next;
      }
      const s = row.reduce((t, x) => t + x.area, 0);
      const thick = s / short;
      let offset = 0;
      for (const it of row) {
        const len = it.area / thick;
        const [rx, ry, rw, rh] = w >= h ? [x, y + offset, thick, len] : [x + offset, y, len, thick];
        const label = `${it.c.name}: ≈ ${n(it.c.tokens)} tokens`;
        rects.push(`<g tabindex="0" role="img" aria-label="${esc(label)}"><title>${esc(label)}</title><rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${Math.max(0, rw - 1).toFixed(1)}" height="${Math.max(0, rh - 1).toFixed(1)}" fill="${it.color}" opacity="${depth === 0 ? 0.35 : 0.9}"/>${depth > 0 && rw > 70 && rh > 18 ? `<text x="${(rx + 4).toFixed(1)}" y="${(ry + 15).toFixed(1)}">${esc(it.c.name.slice(0, Math.floor((rw - 8) / 7)))}</text>` : ""}</g>`);
        if (it.c.children.length > 0) layout(it.c.children, rx, ry, rw, rh, depth + 1, it.color);
        else if (depth === 0) layout([{ ...it.c, children: [] }], rx, ry, rw, rh, depth + 1, it.color);
        offset += len;
      }
      rest = rest.slice(row.length);
      if (w >= h) {
        x += thick;
        w -= thick;
      } else {
        y += thick;
        h -= thick;
      }
    }
  };
  layout(root, 0, 0, width, height, 0);
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="group" aria-label="Treemap">${rects.join("")}</svg>`;
}

function table(root: Node[], total: number): string {
  const rows: string[] = [];
  const walk = (nodes: Node[], depth: number) => {
    for (const c of nodes) {
      rows.push(`<tr><td style="padding-left:${0.5 + depth * 1.25}rem">${esc(c.name)}</td><td>≈ ${n(c.tokens)}</td><td>${((c.tokens / total) * 100).toFixed(1)}%</td></tr>`);
      walk(c.children.slice(0, 15), depth + 1);
    }
  };
  walk(root, 0);
  return `<table><thead><tr><th>Source</th><th>Tokens</th><th>Share</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

/** A single offline HTML file: no scripts, no fonts, no network (A6). */
export function renderHtml(r: Report): string {
  const latest = r.latest;
  const root = latest ? tree(latest.parts) : tree(r.overhead.parts);
  const total = latest?.context ?? r.overhead.total;
  const fixes = r.fixes.map((f) => `<li><strong>${esc(f.title)}</strong> <span class="tag">${f.kind}</span>${f.savesPerTurn > 0 ? ` saves ≈ ${n(f.savesPerTurn)} tokens ${f.savesPer === "turn" ? "per turn" : "per run"}` : ""}<br><small>${esc(f.detail)}</small></li>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ctxbloat report</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1b1b;--muted:#666;--line:#ddd}
@media (prefers-color-scheme:dark){:root{--bg:#161616;--fg:#eee;--muted:#aaa;--line:#333}}
body{margin:0 auto;max-width:1100px;padding:1.5rem 1rem;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
h1{font-size:1.4rem;margin:0 0 .25rem}h2{font-size:1.1rem;margin:2rem 0 .5rem}p{color:var(--muted);margin:.25rem 0}
.chart{width:100%;height:auto;display:block}.chart text{font:12px system-ui,sans-serif;fill:#111;pointer-events:none}
.chart g:focus{outline:none}.chart g:focus rect{stroke:var(--fg);stroke-width:2}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);padding:.3rem .5rem;text-align:left}td+td,th+th{text-align:right;white-space:nowrap}
.tag{font-size:.8em;border:1px solid var(--line);border-radius:4px;padding:0 .3rem}li{margin:.5rem 0}
</style></head><body>
<h1>ctxbloat: ${esc(home(r.project))}</h1>
<p>${esc(r.agents.map((a) => `${a.sessions} ${AGENT_LABELS[a.agent]} session${a.sessions === 1 ? "" : "s"}`).join(", "))}. Fixed overhead ≈ ${n(r.overhead.total)} tokens before the first message.</p>
<p>${latest ? `Charts show the newest ${esc(AGENT_LABELS[latest.agent])} session at its last request: ${n(latest.context)} tokens (exact total; the split by source is estimated).` : "No usage was logged, so the charts show the fixed overhead only (estimated)."}</p>
<h2>Flame graph</h2>${flame(root, total, 1100)}
<h2>Treemap</h2>${treemap(root, 1100, 520)}
<h2>Fixes</h2><ol>${fixes || "<li>No fixes found.</li>"}</ol>
<h2>Table</h2>${table(root, total)}
${r.notes.map((x) => `<p>Note: ${esc(x)}</p>`).join("")}
<p>Generated by ctxbloat ${esc(r.version)}. ≈ marks estimates.</p>
</body></html>
`;
}

/** The share card: aggregate numbers only (A10), as an SVG. */
export function renderCard(before: number, after: number | undefined): string {
  const title = after === undefined ? `${n(before)} tokens before my first message` : `Context overhead: ${n(before)} → ${n(after)} tokens`;
  const sub = after === undefined ? "measured with ctxbloat" : `${Math.round((1 - after / Math.max(1, before)) * 100)}% less before the first message · measured with ctxbloat`;
  const max = Math.max(before, after ?? 0, 1);
  const bar = (y: number, v: number, label: string, color: string) => `<rect x="60" y="${y}" width="${Math.max(4, (v / max) * 1080)}" height="56" rx="6" fill="${color}"/><text x="72" y="${y + 37}" class="b">${label} ≈ ${n(v)}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
<style>.t{font:700 54px system-ui,sans-serif;fill:#fff}.s{font:28px system-ui,sans-serif;fill:#c9c9c9}.b{font:600 26px system-ui,sans-serif;fill:#111}</style>
<rect width="1200" height="630" fill="#1d2330"/>
<text x="60" y="140" class="t">${esc(title)}</text>
<text x="60" y="195" class="s">${esc(sub)}</text>
${bar(300, before, after === undefined ? "Now" : "Before", "#f28e2b")}
${after === undefined ? "" : bar(390, after, "After", "#59a14f")}
<text x="60" y="580" class="s">npx ctxbloat</text>
</svg>
`;
}
