#!/usr/bin/env bun
// cochange-impact — cross-product hidden-coupling map + "what else will I have to touch?" for ~/pens/**.
// Theory: evolutionary coupling recovers dependencies no import graph shows (Kagdi/Maletic MSR'07);
//   repowise (docs.repowise.dev/multi-repo/cross-repo) pairs same-author commits ACROSS repos within a window;
//   MDPI Software 5(1):11 (2026) warns co-committal is only meaningful for small-scope commits and that
//   strength (CCS) beats raw frequency (CCF) -> we drop tangled commits and rank by confidence * log(support).
// Hypothesis: pens' ~20 git repos have cross-pen couplings (e.g. a ranch file + an olympus file always edited
//   in the same agent burst) that no MANIFEST declares; they predict follow-up edits for agents.
// Seed: bootstrap over commits; edges that survive most resamples are reported.
// Run: bun -i cochange-impact.ts --seed 5 --boot 8 --window 20 [--file <path>] [--since 90.days] [--json]
import { parseArgs } from "node:util";
import { $ } from "bun";
import { homedir } from "node:os";
const { values: a } = parseArgs({ options: {
  seed: { type: "string", default: "5" }, boot: { type: "string", default: "8" }, window: { type: "string", default: "20" },
  since: { type: "string", default: "120.days" }, "max-files": { type: "string", default: "12" }, root: { type: "string", default: homedir() + "/pens" },
  file: { type: "string" }, top: { type: "string", default: "15" }, "min-co": { type: "string", default: "3" }, json: { type: "boolean", default: false },
  ignore: { type: "string", default: "(^|/)(AGENTS|README|CLAUDE|TODO|LICENSE)(\\.\\w+)?(\\.md)?$|(^|/)\\.(gitignore|envrc|meta[\\w-]*\\.yaml)$|(^|/)(mise\\.toml|pens\\.yaml|FORKS-report\\.\\w+|package\\.json|pitchfork\\.toml)$" },
}});
let s = Number(a.seed) >>> 0; const rnd = () => ((s ^= s << 13, s ^= s >>> 17, s ^= s << 5) >>> 0) / 2 ** 32;
const gitDirs = (await $`find ${a.root} -maxdepth 4 -name .git -type d -not -path "*/backups/*" -not -path "*/.archive*" -not -path "*/.consolidate*" -not -path "*/node_modules/*" -not -path "*/git-backup*"`.nothrow().quiet().text()).split("\n").filter(Boolean);
const IGN = new RegExp(a.ignore!);
type C = { repo: string; t: number; author: string; files: string[] };
const commits: C[] = [];
for (const g of gitDirs) {
  const repo = g.replace(/\/\.git$/, ""); const rel = repo.replace(a.root, "pens");
  const out = await $`git -C ${repo} log --since=${a.since} --no-merges --name-only --format=@@%ct%x09%ae`.nothrow().quiet().text();
  for (const blk of out.split("@@").slice(1)) {
    const [hdr, ...fs] = blk.split("\n"); const [ct, ae] = hdr.split("\t");
    const files = fs.filter(f => f && !/(^|\/)(bun\.lock|package-lock\.json|CHANGELOG(\.agents)?\.md|MODULE\.bazel\.lock)$/.test(f)).map(f => `${rel}/${f}`).filter(f => !IGN.test(f));
    if (files.length) commits.push({ repo: rel, t: +ct * 1000, author: ae, files });
  }
}
commits.sort((x, y) => x.t - y.t);
const unit = (f: string) => f.split("/").slice(0, f.includes("/product/") ? f.split("/").indexOf("product") + 2 : 3).join("/"); // product-level
// change-sets: (1) each small commit, (2) cross-repo bursts: same author, different repos, within window minutes
const W = Number(a.window) * 60e3, MAXF = Number(a["max-files"]);
const sets: { files: string[]; cross: boolean }[] = commits.filter(c => c.files.length <= MAXF).map(c => ({ files: c.files, cross: false }));
for (let i = 0; i < commits.length; i++) for (let j = i + 1; j < commits.length && commits[j].t - commits[i].t <= W; j++)
  if (commits[j].repo !== commits[i].repo && commits[j].author === commits[i].author && commits[i].files.length <= MAXF && commits[j].files.length <= MAXF)
    sets.push({ files: [...commits[i].files, ...commits[j].files], cross: true });
console.error(`[cochange] ${gitDirs.length} repos, ${commits.length} commits since ${a.since}, ${sets.length} change-sets (${sets.filter(x => x.cross).length} cross-repo bursts), seed=${a.seed}`);
function mine(sample: typeof sets, key: (f: string) => string) {
  const n = new Map<string, number>(), co = new Map<string, number>();
  for (const st of sample) { const u = [...new Set(st.files.map(key))]; if (u.length > 25) continue;
    for (const x of u) n.set(x, (n.get(x) ?? 0) + 1);
    for (const x of u) for (const y of u) if (x < y) co.set(x + "\u0000" + y, (co.get(x + "\u0000" + y) ?? 0) + 1); }
  return { n, co };
}
const B = Number(a.boot); const minCo = Number(a["min-co"]);
function edges(key: (f: string) => string, filt: (x: string, y: string) => boolean) {
  const surv = new Map<string, number>();
  for (let b = 0; b < B; b++) { const smp = sets.map(() => sets[Math.floor(rnd() * sets.length)]); const { co } = mine(smp, key);
    for (const [k, c] of co) if (c >= minCo) surv.set(k, (surv.get(k) ?? 0) + 1); }
  const { n, co } = mine(sets, key);
  return [...co].filter(([k, c]) => c >= minCo && (surv.get(k) ?? 0) / B >= 0.7).map(([k, c]) => { const [x, y] = k.split("\u0000");
    const conf = c / Math.min(n.get(x)!, n.get(y)!); return { x, y, co: c, conf: +conf.toFixed(2), stab: +((surv.get(k) ?? 0) / B).toFixed(2), score: conf * Math.log2(1 + c) }; })
    .filter(e => filt(e.x, e.y)).sort((p, q) => q.score - p.score);
}
const pen = (f: string) => f.split("/")[1];
if (a.file) {
  const target = a.file.replace(/^.*?\/pens\//, "pens/");
  const { n, co } = mine(sets, f => f); const base = n.get(target) ?? 0;
  const preds = [...co].filter(([k]) => k.split("\u0000").includes(target)).map(([k, c]) => ({ file: k.split("\u0000").find(z => z !== target)!, co: c, conf: +(c / Math.max(1, base)).toFixed(2) }))
    .sort((p, q) => q.conf - p.conf || q.co - p.co).slice(0, Number(a.top));
  if (a.json) console.log(JSON.stringify({ file: target, changes: base, predictions: preds }, null, 1));
  else { console.log(`${target}: changed in ${base} change-sets. Likely also needs touching:`); for (const p of preds) console.log(`  ${(p.conf * 100).toFixed(0).padStart(3)}%  (${p.co}x)  ${p.file}`); }
  process.exit(0);
}
const cross = edges(unit, (x, y) => pen(x) !== pen(y)).slice(0, Number(a.top));
const intra = edges(unit, (x, y) => pen(x) === pen(y) && x !== y).slice(0, Number(a.top));
if (a.json) console.log(JSON.stringify({ seed: a.seed, commits: commits.length, cross, intra }, null, 1));
else {
  console.log(`== hidden CROSS-PEN couplings (product level, stable >=70% of ${B} bootstraps) ==`);
  for (const e of cross) console.log(`conf ${e.conf.toFixed(2)}  co ${String(e.co).padStart(3)}  stab ${e.stab}  ${e.x}  <->  ${e.y}`);
  console.log(`== strongest intra-pen product couplings ==`);
  for (const e of intra) console.log(`conf ${e.conf.toFixed(2)}  co ${String(e.co).padStart(3)}  stab ${e.stab}  ${e.x}  <->  ${e.y}`);
}
