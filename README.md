# u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Joppy26/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Joppy26/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Bounty: https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899

A deterministic pump.fun paper-trading bot for the `agent-fun/replay/v2` harness.

## Strategy

Selective broad-flow momentum: buy only young-but-liquid curves (real reserve
roughly 4.5-28 SOL, so the 1%-of-reserve order cap allows a meaningful size)
where at least eleven distinct buyers pushed buy flow to at least 78% of recent
volume and price is rising but not vertical. Single-whale and creator-heavy
flow is rejected. One entry per mint, sized 0.02-0.045 SOL and never above the
order cap. Exits: hard stop at -10% estimated net value, trailing take-profit
after a +10% peak, bank at +30%, flow-flip and liquidity-drain exits, and a
time stop that recycles the five position slots toward the 20 distinct
round-trip guardrail. If round-trip pace falls behind the 24h window, entry
filters loosen in two steps; equity drawdown shrinks size and halts new buys
past 30%. No clock, environment, randomness, or network: two executions
produce byte-identical replies.

## Run

```sh
node main.ts
```

Reads harness JSON lines (hello/batch/done) on stdin and writes one reply line
per batch on stdout, via the vendored SDK shim in `vendor/makefun-bot.ts`
(byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`). Node 22.18+.

<sub>Entered on [make.fun](https://make.fun/?ref=calm-meteor-20&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
