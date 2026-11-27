# PNG squeeze — lossless recompression

One program (`main.ts`, Node 22, no dependencies) that rewrites each 1280×720 RGBA
screenshot as the smallest lossless PNG it can: colour-type reduction (palette /
grey / RGB / RGBA, with a tRNS key when a single transparent value exists),
per-scanline filter screening (fixed, minimum-sum, fewest-pairs and per-row brute
force at zlib level 6), then the winner re-encoded with zlib level 9 and with a
built-in lazy-matching optimal-parse DEFLATE, keeping the smallest stream.
Deterministic: fixed work, no clock, no randomness — two runs write identical bytes.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG,
27 November 2026" bounty, $100 in USDC.

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Node 22](https://img.shields.io/badge/node-22-green)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Practice-set score (kit scorer): **706,911 / 1,000,000** — house baseline
(fixed-paeth) scores 420,399 on the same set. Every instance answered, pixel-exact.

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

With local dirs (as the kit's starter documents):

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
