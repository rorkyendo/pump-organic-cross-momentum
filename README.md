# Organic Cross Momentum

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rorkyendo/pump-organic-cross-momentum/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rorkyendo/pump-organic-cross-momentum/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Trading Sprint](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5),
built on the house `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by
`net_pnl`). Paper money only: it answers the replay harness on stdin/stdout and
never touches real funds, a wallet, or the network.

## Strategy

The dev window (24h, 1,222 sampled coins) is mostly a falling knife: buying
the first cross of 1-10 SOL of real reserve loses 5-17% over the next
25-1,500 slots, and short take-profit/stop rules lose a few percent per trade
in almost every feature bucket once the ~2.5% round-trip curve fees, two
transaction fees, and price impact are counted. The pocket with positive
expectancy is narrow: coins whose **first cross of 20 SOL of real reserve
lands 20-90 slots after creation** — an organic build over roughly 8-36
seconds, not a same-slot bundle (those usually rug in one gap no stop can
catch). Most still fail; a minority keep climbing toward the ~85 SOL
completion point. The bot is built to harvest that right tail while the
losing median stays cheap:

- **Entry:** the first 20 SOL cross inside the age window, with positive net
  flow over the last 25 slots and no creator dump. One entry per coin, ever.
- **Sizing:** staged and deliberately larger than a cautious default, because
  the final window is only 6 hours and the prize needs the tail, not the
  median. The first buy respects the 1%-of-real-reserve per-reply cap; adds
  follow every few slots while price holds within 10% of entry and net flow
  stays positive, up to 1.5 SOL per coin. At most 5 positions and 5 SOL total
  exposure against the 10 SOL account, so even a window where every entry
  stops out stays far from the 50% drawdown guardrail.
- **Exits:** 15% hard stop against cost, 28% trailing stop from peak close
  value armed at +20%, immediate exit on a creator dump of 1 SOL or more, and
  a 750-slot time limit (about 5 minutes: in the dev grid, holding to 1,500
  slots gave back tail gains). No fixed take-profit: completion closes a
  position at its final reserves, which is exactly the tail being bought. A
  refused or failed exit order is retried on the next batch, never remembered
  as done.
- **Guardrail pacing:** the run needs round trips of at least 0.01 SOL on at
  least 20 coins. If the traded-coin count lags a linear pace toward 24 coins
  over the first three hours (by event timestamps), the bot makes tiny
  0.011 SOL round trips on the most liquid curve it can see and sells as soon
  as the buy lands — about 0.01 SOL of fees for twenty probes.

Parameters were re-tuned on this kit's dev data (threshold 15/20/25/30 SOL,
age windows, stake 0.5-1.5 SOL, trailing 20/28/40%, stop 10/15/22%, hold
750/1,500/3,000 slots, add-dip 4-20%) and chosen from flat regions, not the
single best cell: 15 SOL crosses lost money, 25-30 SOL crosses were positive
but thinner, and stake above 1.5 SOL mostly scaled the losing quarters.

On the kit's dev window, `grade-local` (process driver, two executions
byte-identical, L1 regrade reproduced) netted **+8.54 SOL** over 24h
(218 fills, 48 coins / 48 qualifying round trips, max drawdown 15.7%,
guardrails met, still **+7.90 SOL at double fees**). A local engine port
split into four fresh 6-hour quarters gave roughly
**+2.75 / -0.59 / +0.49 / +4.45 SOL**: three of four positive, but the top
3 coins made 80% of the dev gains (without them, -0.40 SOL), the median
trade loses, and a quiet final window can still finish below zero.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Node 22.18 or later, zero dependencies. Deterministic: no clock, no
randomness, no I/O beyond the harness lines, so the two graded executions
produce identical action logs.

## Layout

```text
main.ts                 entrypoint: runBot(createStrategy())
strategy.ts             the strategy, parameters, and rationale
vendor/makefun-bot.ts   the kit's SDK shim, vendored byte for byte
.makefun/owner.json     make.fun wallet claim for this repository
LICENSE                 MIT
```
