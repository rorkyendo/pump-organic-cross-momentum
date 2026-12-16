// Pump.fun 6H Paper Trading Sprint entry: filtered momentum, staged sizing.
// See strategy.ts for rationale and README.md for the summary.
// Paper money only: this bot only answers the replay harness on stdin/stdout.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
