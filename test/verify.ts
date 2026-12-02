// Self-contained unit & invariant verification suite for TideSlice (Node 22, zero external deps).

import assert from 'node:assert/strict';
import { BarsState, type Bar, type Batch, type Hello } from '../vendor/makefun-bars.ts';
import { TideSliceStrategy } from '../strategy.ts';

function makeHello(overrides: Partial<Hello> = {}): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: [
      {
        symbol: 'CBBTC',
        mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',
        price_scale: 5,
        qty_scale: 8,
      },
    ],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: 1796120160000,
    caps: {
      max_open_positions: 1,
      max_orders_per_bar: 16,
      max_weight_bps: 10000,
      shorts: false,
      leverage: false,
    },
    fees: {
      fee_bps: 4,
      slippage_bps: 2,
      min_notional_quote_units: '100000000',
    },
    latency_bars: 1,
    ...overrides,
  };
}

function makeBar(t: number, priceUsd: number, depthUsdc = 750_000): Bar {
  const p = String(Math.round(priceUsd * 1e5));
  const d = String(Math.round(depthUsdc * 1e6));
  return {
    symbol: 'CBBTC',
    t,
    o: p,
    h: p,
    l: p,
    c: p,
    v: null,
    o_depth: [d],
    c_depth: [d],
  };
}

// Test 1: Final 4-hour boundary bar (seq 239) emits zero orders (prevents after_end reject)
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  let lastOrders = 0;
  for (let seq = 0; seq < 240; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const bar = makeBar(t, 60_000);
    const batch: Batch = {
      type: 'batch',
      seq,
      t,
      bars: [bar],
      fills: [],
      account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
    };
    state.applyBatch(batch);
    const orders = state.toOrders(strat.onBatch(state, batch));
    state.recordOrders(orders);
    if (seq === 239) lastOrders = orders.length;
  }
  assert.equal(lastOrders, 0, 'bar 239 must emit 0 orders to avoid after_end rejection');
}

// Test 2: Warmup batches emit zero orders while still building indicator state
{
  const hello = makeHello({ warmup_bars: 20 });
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  for (let seq = 0; seq < 20; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const batch: Batch = {
      type: 'batch',
      seq,
      t,
      bars: [makeBar(t, 60_000 + seq * 20)],
      fills: [],
      account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
    };
    state.applyBatch(batch);
    const orders = state.toOrders(strat.onBatch(state, batch));
    assert.equal(orders.length, 0, `warmup bar ${seq} must emit 0 orders`);
  }
  assert.equal(strat.barCount, 20, 'indicators must ingest warmup bars');
}

// Test 3: Orphan-position unwind invariant recovers immediately if an exit order was rejected on a gap
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  strat.mode = 'FLAT'; // Simulate prior exit optimistically transitioning to FLAT
  const t = hello.first_close_ms;
  const batch: Batch = {
    type: 'batch',
    seq: 0,
    t,
    bars: [makeBar(t, 60_000)],
    fills: [],
    account: {
      cash_quote_units: '896000000',
      positions: [{ symbol: 'CBBTC', qty: '173333', cost_quote_units: '104000000' }],
      equity_quote_units: '999999800',
    },
  };
  state.applyBatch(batch);
  const orders = state.toOrders(strat.onBatch(state, batch));
  assert.equal(orders.length, 1, 'must immediately re-issue close order for orphaned position');
  assert.equal(orders[0]!.side, 'sell');
  assert.equal(orders[0]!.side === 'sell' ? orders[0]!.qty : '', '173333');
}

// Test 4: Strict BigInt pre-flight never emits a buy below min_notional or above cash/weightRoom
{
  const hello = makeHello({
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 5000, shorts: false, leverage: false },
  });
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  const t = hello.first_close_ms;
  // Cash = $95 (< $100 min notional)
  const batch: Batch = {
    type: 'batch',
    seq: 0,
    t,
    bars: [makeBar(t, 60_000)],
    fills: [],
    account: { cash_quote_units: '95000000', positions: [], equity_quote_units: '95000000' },
  };
  state.applyBatch(batch);
  const orders = state.toOrders(strat.onBatch(state, batch));
  assert.equal(orders.length, 0, 'must never emit buy below min_notional');
}

// Test 5: Byte-for-byte determinism across two independent runs
{
  const runOnce = (): string => {
    const hello = makeHello();
    const state = new BarsState(hello);
    const strat = new TideSliceStrategy();
    const log: string[] = [];
    for (let seq = 0; seq < 120; seq++) {
      const t = hello.first_close_ms + seq * 60_000;
      const price = 60_000 * (1 + 0.00025 * seq);
      const batch: Batch = {
        type: 'batch',
        seq,
        t,
        bars: [makeBar(t, price)],
        fills: [],
        account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
      };
      state.applyBatch(batch);
      const orders = state.toOrders(strat.onBatch(state, batch));
      state.recordOrders(orders);
      log.push(JSON.stringify(orders));
    }
    return log.join('\n');
  };
  assert.equal(runOnce(), runOnce(), 'independent runs must produce identical order streams');
}

console.log('All TideSlice unit & invariant tests passed.');
