// pump-paper-sprint-dec15: concentrated breakout / shallow-dip paper
// trader for make.fun's pumpfun-replay template. Strategy and rationale
// live in strategy.ts; vendor/makefun-bot.ts is the kit SDK vendored
// byte for byte. Paper money only; no real funds are traded.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();
await runBot(strategy);
