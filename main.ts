// TideSlice: Entry point for agent-fun/bars-replay/v1 (Node 22, zero external deps).
// Reads one closed 1-minute cbBTC bar per batch from stdin and emits deterministic BigInt-verified orders.

import { runBars } from './vendor/makefun-bars.ts';
import { TideSliceStrategy } from './strategy.ts';

const strategy = new TideSliceStrategy();

await runBars({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
