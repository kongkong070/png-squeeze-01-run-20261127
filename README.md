# png-squeeze-01 — Lossless PNG Recompressor

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kongkong070/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kongkong070/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A from-scratch Node 22 program that losslessly rewrites each 1280×720 RGBA
screenshot as the smallest PNG it can: it decodes the stored PNG, shrinks the
colour form when the pixels allow it (palette of ≤ 256 colours, grey,
grey+alpha, RGB, else RGBA), tries several whole-image filter plans in one
pass (per-row best by minimum signed sum or by fewest distinct byte pairs,
plus fixed None / Paeth), compresses each with zlib level 9, and keeps the
smallest stream. Deterministic: two runs write byte-identical files.

Practice set (kit): **676,869 / 1,000,000** — house baseline fixed-paeth
scores 420,399 on the same set. All 8 instances answered, well inside the
60 s wall budget (~12 s of CPU for the whole set).

Run: `node main.ts` with `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`
(defaults `/input` and `/output`). Standard library only.
