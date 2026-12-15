# fleet-lens (lane D, 2026-12-01)

Three read-only analysis CLIs over real pens data. Each is seeded (bootstrap or jitter) so results can be checked for stability.

| CLI | File | Reads | What it does |
|---|---|---|---|
| `pens-motifs` | motif-forge.ts | kappa SQLite + tau JSONL sessions | BPE procedural-motif mining, giving candidate skills and anti-motifs that are followed by errors |
| `pens-pforest` | precedence-forest.ts | `pitchfork logs <daemon> --since` | LOGOS-style precedence forest: separates chronic noise from acute cascades and their stable roots |
| `pens-impact` | cochange-impact.ts | git log of every repo under ~/pens | Cross-pen hidden coupling, plus `--file X` to predict what else needs touching |

Nothing writes outside stdout, except `pens-motifs --skills DIR`. No secrets are needed.
Rollback: `rm ~/.local/bin/pens-{motifs,pforest,impact}` and `git -C ~/pens/ranch revert <commit>`.
