# pump-sprint-541

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/azna110/pump-sprint-541/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/azna110/pump-sprint-541/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint
(`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL on a frozen
6-hour final window). No real funds, no network, no wall clock, no
randomness: every decision is a pure function of the harness batches.

## Strategy

Broad fresh-curve momentum loses on the dev window: most curves die within
minutes, and ~1.25% curve fees per side plus transaction fees tax every
round trip. The one segment that stayed positive across both halves of the
dev window and neighbouring thresholds was **late-stage strength**:

- **Core entries** — a curve already holding at least 40 SOL of real
  reserve (over halfway to migration), price within 10% of its peak,
  buy flow over the last 600 slots at least 3.5x sell flow (and at least
  2.5 SOL of buys), creator has not sold, coin not stale. Entries are
  judged only on the coin's own trades, so old sell flow ageing out of
  the window cannot inflate the ratio after momentum fades.
- **Sizing** — up to 0.5 SOL per core entry (the 1%-of-real-reserve order
  cap usually binds first), pyramiding to at most 0.75 SOL total cost and
  only while the position is already in profit on net marks.
- **Core exits** — medium, judged on estimated net sell value (curve fees,
  transaction fee and price impact included): take profit at +36%, hard
  stop at -24%, trailing stop armed at +11% with 15% giveback, exit on
  flow reversal (300-slot sell flow over 1 SOL and buy/sell under 0.5),
  and an 1,800-slot time stop. Dumps gap through stops, so strength is
  banked early instead of held for a full migration run.
- **Filler sleeve** — the guardrail asks for round trips of at least
  0.01 SOL on at least 20 coins, while core coins are only a handful per
  window. A capped sleeve buys young curves (1-3 SOL real reserve, at
  least 4 distinct buyers, price near peak) at 0.015 SOL with fast exits
  (+25% / -15% / trailing / 600-slot time stop), at most 30 entries and
  never while 3 or more positions are already committed, so it cannot
  crowd out a core entry. Its expected cost is a few hundredths of a SOL.

## Dev-window result (local grade, process driver)

- Net PnL **+0.118 SOL** on 10 SOL paper capital (return +1.18%)
- 84 fills over 41 coins, 41 round trips, win rate 41.5%
- Max drawdown 6.9%; guardrails met (41 coins with a >= 0.01 SOL round
  trip, drawdown well under the 50% cap)
- Fees 0.144 SOL curve + 0.009 SOL transaction; at 2x fees net PnL would
  be -0.034 SOL, so the edge is real but thin and fee-sensitive
- Top 3 coins made 53% of the gains; without them net PnL is -0.47 SOL —
  concentration is the main risk
- Stress copies (`grade-local --stress 20`, 13 of 20 finished before a
  local timeout): median +0.02 SOL, 7 positive / 6 negative, range
  -0.57 to +0.55 SOL. The median copy is barely positive, so the edge
  survives resampling but with little margin

The dev window is 24 hours; the final is a separate frozen 6 hours, so
core-entry count will be smaller and variance higher. Nothing here is a
forecast.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored
- `LICENSE` — MIT
