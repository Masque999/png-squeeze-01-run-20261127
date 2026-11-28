[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Masque999/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Masque999/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# Squeeze Screenshots into the Smallest PNG

A lossless PNG compressor for 1280×720 RGBA screenshots: it re-encodes each
screenshot as the smallest exact PNG it can, every pixel's red, green, blue
and alpha decoded byte for byte.

How it works (`main.ts`, Node 22, no dependencies):

- **Shrink the representation first** — a palette when the image holds at most
  256 distinct colours, grey (or grey+alpha) when every pixel is grey, plain
  RGB when every pixel is opaque, RGBA otherwise; a single transparent value
  can be keyed with `tRNS` instead of carrying an alpha channel.
- **Choose filters per row** — the five fixed filters plus three adaptive
  choices: minimum-sum, fewest distinct byte pairs, and brute force (each
  filter actually deflated against the 32 KiB written before the row).
- **Deflate hard** — candidates are screened at zlib level 6, the best two
  re-weighed at level 9, and the winner tried under several zlib settings
  (memLevel 5 and 6 beat 8 and 9 on these noisy screenshots).

Local run on the practice set: score **711,970** (house baseline: 420,399),
all 8 instances answered, deterministic across runs, ~25 s for the set.

Run: `MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts`
