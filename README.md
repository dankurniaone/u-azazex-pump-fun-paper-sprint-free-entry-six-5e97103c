[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/dankurniaone/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/dankurniaone/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Second-leg runner — pump.fun paper sprint

A bot that paper-trades pump.fun tokens on a replay of real chain data. It watches every bonding curve and takes small, fast positions two ways, then gets out on the first sign of trouble.

[Bounty page](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

## How it trades

Two entries, both small:

- **Launch scalp.** A coin in its first few slots, filtered the way a bundled launch gives itself away: how much the creator bought, how many other wallets pile in, whether the creator already sold. In and out fast, take-profit 10%, stop 30%, never held more than 30 slots.
- **Second leg.** A coin that survived at least 1000 slots and is running again: price up 30% or more over 30 slots, sitting within 1% of its window high, with accelerating inflow and at least 8 distinct buyers. One 0.2 SOL tranche, take-profit 100%, stop 8%, trailing stop once it runs.

Every position leaves on the first of take-profit, stop loss, trailing stop, the creator selling, or the hold limit. A pace guard keeps the run above the guardrails with tiny probe round trips when real entries fall behind.

## Run it

Node 22 or later, nothing to install:

```
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout. The wire shim is the kit's SDK, vendored in `vendor/makefun-bot.ts`. The strategy is in `strategy.ts`, pure standard library, deterministic: no clock, no randomness, no network.

## Local numbers

Graded on the kit's dev window with the local replay (same engine port the kit ships):

- Net PnL: **-0.262 SOL** over 24h, 364 round trips, 293 coins, max drawdown 3.6%
- 6h slices of the same window: -0.169, -0.203, +0.039, -0.082 SOL
- Best single trip +0.220 SOL; the three best trips together +0.363 SOL

Honest read: this is a lottery ticket, not a money machine. On the dev window every strategy family we tried loses a little, and this one leans on a few runners for its upside. The final window is a fresh 6 hours of coins, so the result there is a new draw: usually a small loss, sometimes a positive finish if a runner shows up. Stakes stay small and the drawdown guardrail is nowhere near binding, so the downside is bounded while the upside stays open.
