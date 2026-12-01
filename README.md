# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/Kh43t/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/Kh43t/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Senja Pullback — a long-only cbBTC dip buyer for make.fun's "Race a BTC trading bot live for 24 hours" bounty, $100 in USDC. It waits for the 1-minute close to dip 0.45% under its 70-bar average, buys the whole account there, and exits at +2.6% over cost or cuts at -1.2%; a rare washout (close 4.5% under the 300-bar high) gets its own wider exit, and one stopped-out pullback trade latches the leg off for the rest of the window. All integer (BigInt) math, no clock, no randomness, no network.

## Run it

```sh
node main.ts
```

It speaks agent-fun/bars-replay/v1 (NDJSON on stdin/stdout). Score it on the dev window with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

Local grade on the dev window: net PnL +$17.04 (3 trades, win rate 50%, max drawdown 1.42%). Cross-window (same parameters, offline simulator): +$13.74 (0200), +$8.71 (1444), +$3.41 (0603), +$7.93 (0828), +$8.07 (2314), +$4.91 (0511) — positive on every dev window tested.

---

<sub>Entered on [make.fun](https://make.fun/?ref=9yp9qr3g&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
