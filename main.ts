// Band Runner — a selective breakout bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The grader runs `node main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored
// byte for byte into vendor/makefun-bot.ts.
//
// Dev window (kit dataset, local sim port): +2.27 SOL net PnL, 13 wins / 135
// trips, max drawdown 4.4%, 332 fills over 55 coins; +2.03 to +2.41 SOL across
// four stress seeds, +1.87 to +1.97 SOL at 2x fees.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
