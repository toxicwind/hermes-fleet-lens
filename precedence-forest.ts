#!/usr/bin/env bun
// precedence-forest — LOGOS-style zero-prior-knowledge incident triage over the whole pitchfork fleet.
// Theory: LOGOS (arXiv 2610.02297) collapses raw logs into "precedence forests" using entity/event
//   co-occurrence + temporal precedence, no traces/topology. LagRCA (FSE'26, doi 10.1145/3803437.3805219)
//   says downstream symptoms lag upstream causes -> earliest-fault + nearest-earlier-co-occurring parent.
// Hypothesis: pens' 13 daemons emit floods of WARN/ERROR; most are chronic background (same template in most
//   windows); the remaining onsets form a few cascades whose roots are ONE upstream entity (an MCP server,
//   an agent, a port) — that root is what to fix, not the loudest daemon.
// Seed: jitters window size/offset; roots that survive all jitters are reported as stable.
// Run: bun -i precedence-forest.ts --hours 6 --seed 3 --window 60 --jitter 4 [--daemons a,b] [--json]
import { parseArgs } from "node:util";
import { $ } from "bun";
const { values: a } = parseArgs({ options: {
  hours: { type: "string", default: "6" }, seed: { type: "string", default: "1" }, window: { type: "string", default: "60" },
  jitter: { type: "string", default: "4" }, daemons: { type: "string" }, chronic: { type: "string", default: "0.35" },
  top: { type: "string", default: "8" }, json: { type: "boolean", default: false }, "max-lines": { type: "string", default: "60000" },
}});
let s = Number(a.seed) >>> 0; const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
const since = new Date(Date.now() - Number(a.hours) * 3600e3);
const pad = (n: number) => String(n).padStart(2, "0");
const sinceStr = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}:00`;
const daemons = a.daemons ? a.daemons.split(",") :
  (await $`pitchfork list`.nothrow().quiet().text()).split("\n").map(l => l.trim().split(/\s+/)).filter(x => x[1] === "running").map(x => x[0]);

type Ev = { t: number; d: string; sev: number; tpl: string; ents: string[]; raw: string };
const evs: Ev[] = []; const SEV = /\b(FATAL|PANIC|panic|ERROR|error|ERR|Failed|failed|WARN|warn|WARNING|Crashed|unreachable|refused|timeout)\b/;
const year = new Date().getFullYear();
for (const d of daemons) {
  const out = await $`timeout 25 pitchfork logs ${d} --since ${sinceStr}`.nothrow().quiet().text();
  const lines = out.split("\n").slice(-Number(a["max-lines"]));
  for (const raw of lines) {
    const m = raw.match(/^(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) (.*)$/); if (!m) continue;
    const body = m[6]; const sm = body.match(SEV); const sev = !sm ? 0 : /FATAL|PANIC|panic|Crashed/.test(sm[1]) ? 3 : /ERR|rror|ailed|unreachable|refused/.test(sm[1]) ? 2 : 1;
    const t = new Date(year, +m[1] - 1, +m[2], +m[3], +m[4], +m[5]).getTime();
    const ents = new Set<string>([`daemon:${d}`]);
    for (const x of body.matchAll(/\b(agent|server|id|upstream|model|provider|tool|path|host|service|client)["']?\s*[=:]\s*"?([\w.\/:@-]{2,60})/g)) ents.add(`${x[1]}:${x[2]}`);
    for (const x of body.matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]|\bport[ =:"]+)[:]?(\d{4,5})\b/g)) if (+x[1] > 1000) ents.add(`port:${x[1]}`);
    const tpl = body.replace(/^\S+\s+/, "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "<ts>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "<uuid>")
      .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>").replace(/\d+(\.\d+)?/g, "<n>").replace(/"[^"]{25,}"/g, "<str>").slice(0, 160);
    evs.push({ t, d, sev, tpl, ents: [...ents], raw: body.slice(0, 220) });
  }
}
const faults = evs.filter(e => e.sev > 0).sort((x, y) => x.t - y.t);
console.error(`[pforest] ${daemons.length} daemons, ${evs.length} lines since ${sinceStr}, ${faults.length} fault lines, seed=${a.seed}`);

function forest(W: number, off: number) {
  const win = (t: number) => Math.floor((t - since.getTime() + off) / W);
  const nW = Math.max(1, win(Date.now()) + 1);
  const tplWins = new Map<string, Set<number>>();
  for (const e of faults) (tplWins.get(e.d + "|" + e.tpl) ?? tplWins.set(e.d + "|" + e.tpl, new Set()).get(e.d + "|" + e.tpl)!).add(win(e.t));
  const chronic = new Set([...tplWins].filter(([, w]) => w.size / nW >= Number(a.chronic)).map(([k]) => k));
  const acute = faults.filter(e => !chronic.has(e.d + "|" + e.tpl));
  // onsets: windows where acute faults span >=2 daemons
  const byWin = new Map<number, Ev[]>(); for (const e of acute) (byWin.get(win(e.t)) ?? byWin.set(win(e.t), []).get(win(e.t))!).push(e);
  const onsets = [...byWin].filter(([, es]) => new Set(es.map(e => e.d)).size >= 2).map(([w]) => w).sort((x, y) => x - y);
  // precedence: first fault per entity; parent = nearest earlier entity that co-occurred with it (same event or same window)
  const first = new Map<string, Ev>(); const co = new Map<string, Set<string>>();
  for (const e of acute) {
    for (const x of e.ents) { if (!first.has(x)) first.set(x, e); for (const y of e.ents) if (x !== y) (co.get(x) ?? co.set(x, new Set()).get(x)!).add(y); }
  }
  for (const [, es] of byWin) { const ents = [...new Set(es.flatMap(e => e.ents))]; if (ents.length > 40) continue;
    for (const x of ents) for (const y of ents) if (x !== y) (co.get(x) ?? co.set(x, new Set()).get(x)!).add(y); }
  const parent = new Map<string, string | null>();
  for (const [x, e] of first) {
    let best: string | null = null, bt = -Infinity;
    for (const y of co.get(x) ?? []) { const fy = first.get(y)!; if (fy && fy.t < e.t && fy.t > bt && e.t - fy.t <= 30 * W) { best = y; bt = fy.t; } }
    parent.set(x, best);
  }
  const kids = new Map<string, string[]>(); for (const [x, p] of parent) if (p) (kids.get(p) ?? kids.set(p, []).get(p)!).push(x);
  const size = (x: string, seen = new Set<string>()): number => { if (seen.has(x)) return 0; seen.add(x); return 1 + (kids.get(x) ?? []).reduce((n, k) => n + size(k, seen), 0); };
  const roots = [...parent].filter(([, p]) => !p).map(([x]) => ({ root: x, size: size(x), first: first.get(x)! })).filter(r => r.size > 1).sort((x, y) => y.size - x.size);
  return { chronic, onsets, roots, kids, nW };
}
const J = Number(a.jitter); const tally = new Map<string, { hits: number; size: number; ex: Ev }>(); let last: ReturnType<typeof forest> | null = null;
for (let j = 0; j < J; j++) {
  const W = Number(a.window) * 1000 * (0.75 + rnd() * 0.5), off = rnd() * W; const f = forest(W, off); last ??= f;
  for (const r of f.roots.slice(0, 20)) { const t = tally.get(r.root) ?? { hits: 0, size: 0, ex: r.first }; t.hits++; t.size = Math.max(t.size, r.size); tally.set(r.root, t); }
}
const stable = [...tally].filter(([, v]) => v.hits / J >= 0.75).sort((x, y) => y[1].size - x[1].size).slice(0, Number(a.top));
const chronicList = [...last!.chronic].map(k => ({ k, n: faults.filter(e => e.d + "|" + e.tpl === k).length })).sort((x, y) => y.n - x.n).slice(0, Number(a.top));
const fmt = (t: number) => new Date(t).toLocaleTimeString("en-US", { hour12: false, timeZone: "America/Denver" }) + " MT";
if (a.json) console.log(JSON.stringify({ seed: a.seed, since: sinceStr, lines: evs.length, faults: faults.length, onsets: last!.onsets.length, stable: stable.map(([r, v]) => ({ root: r, ...v, ex: v.ex.raw })), chronic: chronicList }, null, 1));
else {
  console.log(`== chronic background (template present in >=${Number(a.chronic) * 100}% of windows) — fix-once noise ==`);
  for (const c of chronicList) console.log(`${String(c.n).padStart(6)}x  ${c.k.slice(0, 150)}`);
  console.log(`== acute cascade onsets: ${last!.onsets.length} windows with faults spanning >=2 daemons ==`);
  console.log(`== stable precedence roots (survive >=75% of ${J} jitters) ==`);
  for (const [r, v] of stable) {
    console.log(`ROOT ${r}  (subtree ${v.size}, first ${fmt(v.ex.t)} in ${v.ex.d})\n   e.g. ${v.ex.raw.slice(0, 180)}`);
    console.log(`   -> ${(last!.kids.get(r) ?? []).slice(0, 8).join(", ")}`);
  }
}
