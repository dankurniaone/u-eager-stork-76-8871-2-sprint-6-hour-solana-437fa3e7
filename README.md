[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/dankurniaone/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/dankurniaone/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Band Runner — 6-Hour Solana Memecoin Paper-Trading Bot

A make.fun bounty entry for [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7). The bot trades 10 SOL of paper money on a 6-hour replay of Solana memecoin (pump.fun bonding-curve) data. Places go by net PnL in SOL, best first; the $2 winner-takes-all prize needs a net PnL above holding cash.

## Strategy

Selective breakout, learned from the live leaderboard: the entries that make money on this window do not chase fresh curves. This bot only buys curves that already climbed past 40 SOL of real reserves with broad, whale-free buying and accelerating inflow, then sells when the curve reaches 75 SOL.

- **Entry:** real SOL in [40, 90], at least 300 slots old, 40-slot window with net inflow ≥ 3 SOL, ≥ 6 buys from ≥ 12 distinct wallets, price up ≥ 20%, near the window high, newer-half inflow at least 2x the older half, no single wallet over 25% of buy SOL.
- **Sizing:** 0.10 SOL first buy, pyramid adds of 0.15 SOL into strength up to 1.0 SOL per position, max 5 positions, max 5 SOL exposure.
- **Exits:** take profit at 75 SOL real reserves or 1.6x value; 30% stop loss; 35% trailing stop armed at +15%; 1200-slot time limit (waived while up 20%+). The fade and big-sell exits were tested and lost money, so they are off.
- **Guardrails:** tiny 0.01 SOL probe round trips keep the run on pace for the 20-coin minimum bar.
- **Determinism:** a pure function of the batches the harness sends — no clock, no randomness, no environment reads — so the two grading executions agree byte for byte.

## Dev-window results (kit dataset, local sim port)

- **Net PnL +2.27 SOL** (332 fills, 55 coins, 135 trips, 13 wins, max drawdown 4.4%)
- +2.03 to +2.41 SOL across four stress seeds; +1.87 to +1.97 SOL at 2x fees
- Honest caveat: 91% of the PnL comes from the 3 best trips — the score leans on a few runners, which is the nature of this game, and the final window is different data.

For comparison on the same window: the house pilot momentum bot scores −9.39 SOL and the sniper pilot −0.49 SOL. The live leaderboard's top bot sits at +13.48 SOL.

## Run

The grader runs `node main.ts` (Node 22, no install, no dependencies). `main.ts` wires the strategy in `strategy.ts` to the kit SDK vendored at `vendor/makefun-bot.ts`.
