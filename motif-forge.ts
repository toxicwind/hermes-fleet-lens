#!/usr/bin/env bun
// motif-forge — mine reusable procedural "skills" from real agent sessions (kappa SQLite + tau JSONL).
// Theory: agent trajectories are programs (arXiv 2606.16988); BPE over abstract action tokens finds
//   recurring sub-procedures better than n-grams. XRepoSkill (2609.36807) turns them into executable
//   predicates; CodeSkill (2605.25430) keeps failed trajectories as evidence.
// Hypothesis: on pens, a handful of motifs recur across >5% of sessions, and some motifs are followed by
//   tool errors far more often than baseline -> those are "anti-skills" worth a guard skill.
// Seed: bootstrap-resamples sessions; motifs stable across seeds are real, the rest are noise.
// Run: bun -i motif-forge.ts --seed 7 --merges 40 --boot 5 [--db path]... [--tau dir] [--skills out/]
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { readdirSync, statSync, readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const { values: a } = parseArgs({ options: {
  seed: { type: "string", default: "42" }, merges: { type: "string", default: "40" },
  boot: { type: "string", default: "5" }, "min-support": { type: "string", default: "0.04" },
  db: { type: "string", multiple: true }, tau: { type: "string" }, sessions: { type: "string", default: "4000" },
  skills: { type: "string" }, json: { type: "boolean", default: false }, top: { type: "string", default: "15" },
}});
const H = homedir();
const dbs = a.db ?? [join(H, ".local/share/kappa/kappa-main.db"), join(H, ".local/share/kappa/kappa.db")].filter(existsSync);
const tauDir = a.tau ?? join(H, ".tau/agent/sessions");
let s = Number(a.seed) >>> 0; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);

// ---- abstraction: tool call -> coarse action token (same command family/target type => same token)
function abstract(tool: string, input: any): string {
  tool = (tool || "?").toLowerCase();
  if (/bash|shell|exec/.test(tool)) {
    const cmd = String(input?.command ?? input?.cmd ?? "").trim().replace(/^(cd [^&;]+(&&|;)\s*)+/, "");
    const w = cmd.split(/\s+/); let h = (w[0] || "").split("/").pop()!;
    if (["timeout", "sudo", "env", "time"].includes(h)) h = (w.find((x, i) => i > 0 && !/^[-\d]/.test(x) && !x.includes("=")) || h).split("/").pop()!;
    const sub = ["git", "bun", "pitchfork", "gh", "kryptos", "squawk", "systemctl", "docker", "npm", "cargo", "uv", "tailscale"].includes(h) ? ":" + (w[w.indexOf(w.find(x => x.endsWith(h))!) + 1] || "") : "";
    return `sh.${h}${sub}`.replace(/[^\w.:-]/g, "").slice(0, 32);
  }
  const p = String(input?.filePath ?? input?.path ?? input?.file_path ?? "").replace(/:[\d-]+$/, "");
  const ext = p.match(/\.(\w{1,5})$/)?.[1] ?? (p ? "dir" : "");
  return ext ? `${tool}.${ext}` : tool;
}
type Step = { t: string; err: boolean };
const sessions = new Map<string, Step[]>();
for (const f of dbs) {
  try {
    const d = new Database(f, { readonly: true });
    const q = d.query(`select session_id sid, json_extract(data,'$.tool') tool, json_extract(data,'$.state.input') inp,
      json_extract(data,'$.state.status') st from part where json_extract(data,'$.type')='tool' order by session_id, time_created`);
    for (const r of q.iterate() as any) {
      const k = f + "#" + r.sid; let inp: any = {}; try { inp = JSON.parse(r.inp ?? "{}"); } catch {}
      (sessions.get(k) ?? sessions.set(k, []).get(k)!).push({ t: abstract(r.tool, inp), err: r.st === "error" });
    }
  } catch (e) { console.error(`skip ${f}: ${(e as Error).message}`); }
}
function walk(dir: string): string[] { try { return readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".jsonl") ? [p] : []; }); } catch { return []; } }
for (const f of walk(tauDir)) {
  const steps: Step[] = []; const pend = new Map<string, number>();
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line) continue; let o: any; try { o = JSON.parse(line); } catch { continue; }
    if (o.customType === "tool_execution_start") { pend.set(o.data.toolCallId, steps.length); steps.push({ t: abstract(o.data.toolName, o.data.args), err: false }); }
    if (o.message?.role === "toolResult" && o.message.isError && pend.has(o.message.toolCallId)) steps[pend.get(o.message.toolCallId)!].err = true;
  }
  if (steps.length) sessions.set("tau#" + f, steps);
}
const all = [...sessions.entries()].filter(([, v]) => v.length >= 3);
const cap = Number(a.sessions);
console.error(`[motif-forge] ${all.length} sessions, ${all.reduce((n, [, v]) => n + v.length, 0)} tool steps, dbs=${dbs.length}, seed=${a.seed}`);

// ---- BPE over action tokens (sep = "→")
function bpe(seqs: string[][], merges: number) {
  const learned: string[] = []; let cur = seqs.map(x => x.slice());
  for (let m = 0; m < merges; m++) {
    const cnt = new Map<string, number>();
    for (const sq of cur) for (let i = 0; i + 1 < sq.length; i++) if (sq[i] !== sq[i + 1]) { const k = sq[i] + "→" + sq[i + 1]; cnt.set(k, (cnt.get(k) ?? 0) + 1); }
    const best = [...cnt.entries()].sort((x, y) => y[1] - x[1])[0]; if (!best || best[1] < 3) break;
    learned.push(best[0]);
    cur = cur.map(sq => { const o: string[] = []; for (let i = 0; i < sq.length; i++) { if (i + 1 < sq.length && sq[i] + "→" + sq[i + 1] === best[0]) { o.push(best[0]); i++; } else o.push(sq[i]); } return o; });
  }
  return learned;
}
const collapse = (v: Step[]) => v.map(x => x.t).filter((t, i, arr) => i === 0 || t !== arr[i - 1]); // runs collapsed
const B = Number(a.boot); const stab = new Map<string, number>();
for (let b = 0; b < B; b++) {
  const pick = Array.from({ length: Math.min(cap, all.length) }, () => all[Math.floor(rnd() * all.length)][1]);
  for (const m of bpe(pick.map(collapse), Number(a.merges))) stab.set(m, (stab.get(m) ?? 0) + 1);
}
// ---- score each motif on FULL data: support, error-after rate vs baseline (predicate: motif occurs, then error within 3 steps)
const baseErr = all.reduce((n, [, v]) => n + v.filter(x => x.err).length, 0) / Math.max(1, all.reduce((n, [, v]) => n + v.length, 0));
const rows = [...stab.entries()].filter(([m]) => m.split("→").length >= 2).map(([m, hits]) => {
  const parts = m.split("→"); let sup = 0, occ = 0, errAfter = 0;
  for (const [, v] of all) {
    const ts = v.map(x => x.t); let found = false;
    for (let i = 0; i + parts.length <= ts.length; i++) {
      let ok = true; for (let j = 0; j < parts.length; j++) if (ts[i + j] !== parts[j]) { ok = false; break; }
      if (ok) { found = true; occ++; if (v.slice(i + parts.length, i + parts.length + 3).some(x => x.err)) errAfter++; }
    }
    if (found) sup++;
  }
  const errRate = occ ? errAfter / occ : 0;
  return { motif: m, len: parts.length, stability: hits / B, support: sup / all.length, occurrences: occ, errAfter: +errRate.toFixed(3), lift: +(errRate / Math.max(1e-6, 1 - (1 - baseErr) ** 3)).toFixed(2) };
}).filter(r => r.support >= Number(a["min-support"]) || r.lift >= 2 && r.occurrences >= 20);
rows.sort((x, y) => y.stability * y.support * y.len - x.stability * x.support * x.len);
const skills = rows.filter(r => r.stability >= 0.6).slice(0, Number(a.top));
const anti = rows.filter(r => r.lift >= 1.8 && r.occurrences >= 20).sort((x, y) => y.lift - x.lift).slice(0, 8);
if (a.json) console.log(JSON.stringify({ seed: a.seed, sessions: all.length, baseErr, skills, anti }, null, 1));
else {
  console.log(`baseline per-step error rate ${(baseErr * 100).toFixed(2)}%\n== stable procedural motifs (candidate skills) ==`);
  for (const r of skills) console.log(`${r.stability.toFixed(1)} stab  ${(r.support * 100).toFixed(1).padStart(5)}% sess  ${String(r.occurrences).padStart(6)}x  ${r.motif}`);
  console.log(`== anti-motifs (error within 3 steps, lift vs baseline) ==`);
  for (const r of anti) console.log(`lift ${r.lift}  err ${(r.errAfter * 100).toFixed(0)}%  ${r.occurrences}x  ${r.motif}`);
}
if (a.skills) {
  mkdirSync(a.skills, { recursive: true });
  for (const r of [...skills.slice(0, 5), ...anti.slice(0, 3)]) {
    const anti_ = anti.includes(r); const name = (anti_ ? "guard-" : "motif-") + r.motif.replace(/→/g, "-then-").replace(/[^\w-]/g, "").slice(0, 60);
    writeFileSync(join(a.skills, name + ".md"), `---\nname: ${name}\ndescription: ${anti_ ? "Guard: this tool sequence is followed by an error " + (r.errAfter * 100).toFixed(0) + "% of the time" : "Recurring procedure seen in " + (r.support * 100).toFixed(1) + "% of sessions"} (motif-forge seed ${a.seed})\n---\n\nSequence: \`${r.motif}\`\n\nExecutable predicate: \`seq(${r.motif.split("→").map(x => JSON.stringify(x)).join(", ")})\`\nEvidence: ${r.occurrences} occurrences, stability ${r.stability} over ${B} bootstraps, error-after ${r.errAfter}, lift ${r.lift}.\n${anti_ ? "\nBefore running the last step, check the preconditions the previous step was meant to establish; this sequence usually fails on pens.\n" : "\nCandidate for a one-shot script/skill: these steps are repeated by agents by hand.\n"}`);
  }
  console.error(`[motif-forge] wrote skill stubs to ${a.skills}`);
}
