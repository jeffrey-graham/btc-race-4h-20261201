// Self-contained unit, invariant & adversarial test suite for TideSlice (Node 22, zero external deps).

import assert from 'node:assert/strict';
import { BarsState, type Bar, type Batch, type Fill, type Hello } from '../vendor/makefun-bars.ts';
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

// Test 1: Phase-end bars (seq 239 and seq 1439) emit 0 orders to avoid after_end rejection
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  let ordersAt239 = -1;
  let ordersAt1439 = -1;
  for (let seq = 0; seq < 1440; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const batch: Batch = {
      type: 'batch',
      seq,
      t,
      bars: [makeBar(t, 60_000)],
      fills: [],
      account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
    };
    state.applyBatch(batch);
    const orders = state.toOrders(strat.onBatch(state, batch));
    state.recordOrders(orders);
    if (seq === 239) ordersAt239 = orders.length;
    if (seq === 1439) ordersAt1439 = orders.length;
  }
  assert.equal(ordersAt239, 0, 'bar 239 must emit 0 orders');
  assert.equal(ordersAt1439, 0, 'bar 1439 must emit 0 orders');
}

// Test 2: Warmup batches emit 0 orders while still building indicator history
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

// Test 3: Orphan-position unwind recovers immediately EVEN on a missing-bar gap batch
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  // Seed first valid bar so state.close('CBBTC') is non-null
  const t0 = hello.first_close_ms;
  const b0: Batch = {
    type: 'batch',
    seq: 0,
    t: t0,
    bars: [makeBar(t0, 60_000)],
    fills: [],
    account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
  };
  state.applyBatch(b0);
  strat.onBatch(state, b0);

  // Now simulate gap batch (bars: []) while mode === 'FLAT' with an orphaned position
  strat.mode = 'FLAT';
  const b1: Batch = {
    type: 'batch',
    seq: 1,
    t: t0 + 60_000,
    bars: [],
    fills: [],
    account: {
      cash_quote_units: '896000000',
      positions: [{ symbol: 'CBBTC', qty: '173333', cost_quote_units: '104000000' }],
      equity_quote_units: '999999800',
    },
  };
  state.applyBatch(b1);
  const orders = state.toOrders(strat.onBatch(state, b1));
  assert.equal(orders.length, 1, 'must immediately unwind orphaned position even on gap batch');
  assert.equal(orders[0]!.side, 'sell');
  assert.equal(orders[0]!.side === 'sell' ? orders[0]!.qty : '', '173333');
  assert.ok(orders[0]!.max_slippage_bps >= 900 && orders[0]!.max_slippage_bps <= 2000);
}

// Test 4: Strict BigInt pre-flight never emits a buy below min_notional
{
  const hello = makeHello({
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 5000, shorts: false, leverage: false },
  });
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  const t = hello.first_close_ms;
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

// Test 5 (Auditor Adversarial A): Zero-depth bar c_depth: ["0"] never throws BigInt division by zero;
// blocks new buys as illiquid while still permitting emergency exits cleanly!
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  const t0 = hello.first_close_ms;
  // Build enough bars to be past quota trigger, then feed c_depth: ["0"]
  for (let seq = 0; seq < 220; seq++) {
    const t = t0 + seq * 60_000;
    const bar = seq === 219 ? { ...makeBar(t, 60_000), o_depth: ['0'], c_depth: ['0'] } : makeBar(t, 60_000);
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
    if (seq === 219) {
      assert.equal(orders.length, 0, 'zero-depth bar must not throw and must block illiquid new buys');
    }
  }
  // Emergency sell on zero-depth bar must NOT throw and MUST still emit the close order
  strat.mode = 'FLAT';
  const tExit = t0 + 220 * 60_000;
  const exitBatch: Batch = {
    type: 'batch',
    seq: 220,
    t: tExit,
    bars: [{ ...makeBar(tExit, 60_000), o_depth: ['0'], c_depth: ['0'] }],
    fills: [],
    account: {
      cash_quote_units: '800000000',
      positions: [{ symbol: 'CBBTC', qty: '333333', cost_quote_units: '200000000' }],
      equity_quote_units: '999999800',
    },
  };
  state.applyBatch(exitBatch);
  const exitOrders = state.toOrders(strat.onBatch(state, exitBatch));
  assert.equal(exitOrders.length, 1, 'emergency sell must succeed even when c_depth is ["0"]');
  assert.equal(exitOrders[0]!.side, 'sell');
}

// Test 6 (Auditor Adversarial B): Corrupt / zero price bar.c: "0" never throws or poisons indicators
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  const t0 = hello.first_close_ms;
  for (let seq = 0; seq < 10; seq++) {
    const t = t0 + seq * 60_000;
    const bar = seq === 5 ? { ...makeBar(t, 60_000), o: '0', h: '0', l: '0', c: '0' } : makeBar(t, 60_000);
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
  }
  assert.equal(strat.barCount, 9, 'corrupt zero-price bar must be ignored rather than poisoning barCount');
  assert.ok(Number.isFinite(strat.vol1m) && strat.vol1m > 0, 'vol1m must stay finite and positive');
  assert.ok(Number.isFinite(strat.atrBps) && strat.atrBps > 0, 'atrBps must stay finite and positive');
  assert.ok(strat.closes.every((x) => x > 0), 'closes must never contain zero');
}

// Test 7 (Auditor Adversarial C): 4 missing bars at mid-window AND late window (234..237) + bar 238 recovery
{
  const runGapScenario = (gapSet: Set<number>): { trades: number; decRejects: number } => {
    const hello = makeHello();
    const state = new BarsState(hello);
    const strat = new TideSliceStrategy();
    let cash = 1_000_000_000n;
    let qty = 0n;
    let cost = 0n;
    let lastClose = 6_000_000_000n;
    let trades = 0;
    let decRejects = 0;
    let pending: { side: 'buy' | 'sell'; client_id: string; amt: bigint; decidedBar: number }[] = [];
    let nextFills: Fill[] = [];

    for (let seq = 0; seq < 240; seq++) {
      const t = hello.first_close_ms + seq * 60_000;
      const isGap = gapSet.has(seq);
      const bar = isGap ? null : makeBar(t, 60_000);

      for (const p of pending) {
        if (isGap) {
          nextFills.push({
            client_id: p.client_id, symbol: 'CBBTC', side: p.side, status: 'rejected', reason: 'no_bar',
            decided_bar: p.decidedBar, fill_bar: t, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0',
          });
          continue;
        }
        const barO = BigInt(bar!.o);
        if (p.side === 'buy') {
          const spend = (p.amt * 9996n) / 10000n;
          const price = (barO * 10002n) / 10000n;
          const fq = (spend * 10n ** 13n) / (price * 10n ** 6n);
          cash -= p.amt; qty += fq; cost += p.amt; trades += 1;
          nextFills.push({
            client_id: p.client_id, symbol: 'CBBTC', side: 'buy', status: 'filled', reason: null,
            decided_bar: p.decidedBar, fill_bar: t, price: price.toString(), qty: fq.toString(),
            notional_quote_units: p.amt.toString(), fee_quote_units: (p.amt - spend).toString(),
          });
        } else {
          const price = (barO * 9998n) / 10000n;
          const gross = (p.amt * price * 10n ** 6n) / 10n ** 13n;
          const proc = (gross * 9996n) / 10000n;
          cash += proc; cost = (cost * (qty - p.amt)) / qty; qty -= p.amt; trades += 1;
          nextFills.push({
            client_id: p.client_id, symbol: 'CBBTC', side: 'sell', status: 'filled', reason: null,
            decided_bar: p.decidedBar, fill_bar: t, price: price.toString(), qty: p.amt.toString(),
            notional_quote_units: proc.toString(), fee_quote_units: (gross - proc).toString(),
          });
        }
      }
      pending = [];
      if (bar) lastClose = BigInt(bar.c);
      const eq = cash + (qty > 0n ? (qty * lastClose * 10n ** 6n) / 10n ** 13n : 0n);
      const batch: Batch = {
        type: 'batch',
        seq,
        t,
        bars: bar ? [bar] : [],
        fills: nextFills,
        account: {
          cash_quote_units: cash.toString(),
          positions: qty > 0n ? [{ symbol: 'CBBTC', qty: qty.toString(), cost_quote_units: cost.toString() }] : [],
          equity_quote_units: eq.toString(),
        },
      };
      nextFills = [];
      state.applyBatch(batch);
      const orders = state.toOrders(strat.onBatch(state, batch));
      state.recordOrders(orders);
      if (seq === 239 && orders.length > 0) decRejects += orders.length;
      for (const o of orders) {
        pending.push({
          side: o.side,
          client_id: o.client_id,
          amt: BigInt(o.side === 'buy' ? o.notional_quote_units : o.qty),
          decidedBar: t,
        });
      }
    }
    return { trades, decRejects };
  };

  for (const [label, gset] of [
    ['mid-window gaps 100..103', new Set([100, 101, 102, 103])],
    ['late-window gaps 234..237', new Set([234, 235, 236, 237])],
    ['alternating late gaps 220,224,228,232', new Set([220, 224, 228, 232])],
    ['bar 237 gap forcing bar 238 fill at 239', new Set([231, 233, 235, 237])],
  ] as const) {
    const r = runGapScenario(gset);
    assert.ok(r.trades >= 20, `${label}: expected >=20 trades, got ${r.trades}`);
    assert.equal(r.decRejects, 0, `${label}: expected 0 decision rejects, got ${r.decRejects}`);
  }
}

// Test 8 (Auditor Adversarial D): -25 bps open-gap fill anchors entryPrice to f.price with 0 bar-1 false stop
{
  const hello = makeHello();
  const state = new BarsState(hello);
  const strat = new TideSliceStrategy();
  const t0 = hello.first_close_ms;
  // Seed initial bar at $60,000
  const b0: Batch = {
    type: 'batch', seq: 0, t: t0, bars: [makeBar(t0, 60_000)], fills: [],
    account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
  };
  state.applyBatch(b0);
  strat.onBatch(state, b0);

  // Simulate an en-b-1 entry decided at $60,000 that filled 25 bps cheaper at $59,850,
  // and bar 1 closes slightly below at $59,820 (-5 bps vs actual fill, -30 bps vs decision close!)
  strat.mode = 'BULL';
  strat.entryPrice = 6_000_000_000;
  strat.peakCloseHeld = 6_000_000_000;
  strat.entrySeq = 0;
  strat.targetW = 0.21;

  const fillPrice = String(Math.round(59_850 * 1e5));
  const b1: Batch = {
    type: 'batch',
    seq: 1,
    t: t0 + 60_000,
    bars: [makeBar(t0 + 60_000, 59_820)],
    fills: [
      {
        client_id: 'en-b-1', symbol: 'CBBTC', side: 'buy', status: 'filled', reason: null,
        decided_bar: t0, fill_bar: t0 + 60_000, price: fillPrice, qty: '350000',
        notional_quote_units: '210000000', fee_quote_units: '84000',
      },
    ],
    account: {
      cash_quote_units: '790000000',
      positions: [{ symbol: 'CBBTC', qty: '350000', cost_quote_units: '210000000' }],
      equity_quote_units: '999370000',
    },
  };
  state.applyBatch(b1);
  const orders = state.toOrders(strat.onBatch(state, b1));
  assert.equal(strat.entryPrice, Number(fillPrice), 'entryPrice must update to exact execution fill price');
  assert.equal(orders.length, 0, 'must NOT trigger a false bar-1 stop after a cheaper -25 bps open gap fill');
  assert.equal(strat.mode, 'BULL');
}

// Test 9: Determinism, Prefix Invariance & Timestamp-Shift Invariance
{
  const runTrace = (nBars: number, startMs: number): string[] => {
    const hello = makeHello({ first_close_ms: startMs });
    const state = new BarsState(hello);
    const strat = new TideSliceStrategy();
    const out: string[] = [];
    for (let seq = 0; seq < nBars; seq++) {
      const t = startMs + seq * 60_000;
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
      out.push(JSON.stringify(orders));
    }
    return out;
  };
  const a1 = runTrace(120, 1796120160000);
  const a2 = runTrace(120, 1796120160000);
  const shifted = runTrace(120, 1800000000000);
  const prefix = runTrace(80, 1796120160000);
  assert.deepEqual(a1, a2, 'two independent runs must be byte-for-byte identical');
  assert.deepEqual(a1, shifted, 'orders must be strictly timestamp-shift invariant');
  assert.deepEqual(a1.slice(0, 80), prefix, 'first 80 replies must be strictly prefix-invariant');
}

console.log('All 9 TideSlice unit, invariant & adversarial tests passed.');
