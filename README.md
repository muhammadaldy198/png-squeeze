# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/muhammadaldy198/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/muhammadaldy198/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty on make.fun: a Node 22 program (`main.ts`) that rewrites one 1280×720 RGBA screenshot per instance as the smallest lossless PNG it can, decoding every pixel exactly — including the colour of fully transparent pixels.

## How it works

- Decode the input PNG to RGBA (`png.mjs`: CRC-checked chunk reader, all five filters).
- Screen every exact representation (`squeeze.mjs`): colour-type reduction (palette with three orderings, grey, RGB, RGBA, transparent-key tRNS) × filter choice (fixed 0–4, min-sum, pair-count, per-row deflate trial), ranked by zlib level 6.
- Compress the winner with the best of zlib level 9 (four strategies), a lazy-matching JS deflate encoder, and an optimal-parsing JS deflate encoder (`deflate.mjs`): hash chains + run shortcut + previous-match continuation, shortest-path DP over longest/closest matches, cost model iterated from raw byte frequencies, per-block Huffman tables (length-limited package-merge).
- Self-check: decode the answer and compare every pixel before writing; on any failure fall back to a Paeth/zlib-9 RGBA encoding, so every instance is always answered in format.

## Practice set (the kit's own 8 instances)

733,071 / 1,000,000 — deterministic across runs (byte-identical outputs), ~40 s wall for the set on one CPU (limit 60 s). Per-instance bytes: 12,389 / 49,683 / 96,297 / 100,557 / 16,553 / 159,857 / 59,723 / 24,273. House fixed-paeth baseline on the same set: 420,399.

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Node 22, built-ins only, no dependencies. Everything the entry runs ships in this repository.
