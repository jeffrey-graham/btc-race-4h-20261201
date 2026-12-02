// TideSlice: First-Principles 4-Hour Orca Whirlpool cbBTC Microstructure & Tranche Engine.
// Pure deterministic IEEE-754 + BigInt arithmetic, zero external dependencies, Node 22 erasable TS.

import { BPS, type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

export type EngineMode = 'FLAT' | 'BULL' | 'PROBE';

export interface TideSliceConfig {
  shortLen: number;
  midLen: number;
  vReclaimLen: number;
  macroLen: number;
  earlyMinBar: number;
  earlyNetBps: number;
  earlyRangeEff: number;
  earlyPos: number;
  minMacroNetBps: number;
  minMacroRangeEff: number;
  minMacroPos: number;
  minMidNetBps: number;
  minMidRangeEff: number;
  vReclaimNetBps: number;
  vReclaimRangeEff: number;
  maxWeight: number;
  earlyCapW: number;
  volTargetBps: number;
  macroScaleGapBars: number;
  earlyScaleGapBars: number;
  scaleMinGainBps: number;
  failAbortBars: number;
  failAbortMinBps: number;
  failAbortAtrMult: number;
  midStageBars: number;
  midStageStopMinBps: number;
  midStageStopAtrMult: number;
  hardStopMinBps: number;
  hardStopAtrMult: number;
  hardStopMaxBps: number;
  trailMinBps: number;
  trailAtrMult: number;
  trailTightAtrMult: number;
  trailMaxBps: number;
  fastRevTrailMinBps: number;
  fastRevTrailAtrMult: number;
  structExitMinDropBps: number;
  structExitAtrMult: number;
  shockBarBps: number;
  shockVolMult: number;
  shock3BarBps: number;
  maxTrancheUsd: number;
  depthImpactTargetBps: number;
  targetTrades: number;
  quotaSoftHorizon: number;
  quotaHardHorizon: number;
}

export const DEFAULT_CONFIG: TideSliceConfig = {
  // Multi-horizon structural windows (in 1-minute bars)
  shortLen: 25,
  midLen: 50,
  vReclaimLen: 65,
  macroLen: 110,
  // Cost-cleared Range-Efficiency breakout thresholds
  earlyMinBar: 32,
  earlyNetBps: 50,
  earlyRangeEff: 0.66,
  earlyPos: 0.84,
  minMacroNetBps: 46,
  minMacroRangeEff: 0.46,
  minMacroPos: 0.80,
  minMidNetBps: 36,
  minMidRangeEff: 0.50,
  vReclaimNetBps: 64,
  vReclaimRangeEff: 0.60,
  // Volatility-targeted conviction limits
  maxWeight: 0.96,
  earlyCapW: 0.65,
  volTargetBps: 12.0,
  // Conviction-aware breakout-integrity scaling
  macroScaleGapBars: 1,
  earlyScaleGapBars: 2,
  scaleMinGainBps: -3,
  // Smooth 3-tier protective stop ramp (eliminates false-breakout drawdowns)
  failAbortBars: 12,
  failAbortMinBps: 22,
  failAbortAtrMult: 2.5,
  midStageBars: 36,
  midStageStopMinBps: 46,
  midStageStopAtrMult: 4.2,
  hardStopMinBps: 85,
  hardStopAtrMult: 7.0,
  hardStopMaxBps: 135,
  // Velocity-adaptive trailing & magnitude-cleared structural exit
  trailMinBps: 90,
  trailAtrMult: 7.2,
  trailTightAtrMult: 5.0,
  trailMaxBps: 150,
  fastRevTrailMinBps: 52,
  fastRevTrailAtrMult: 4.4,
  structExitMinDropBps: 55,
  structExitAtrMult: 5.0,
  // Crash / macro volatility shock protection
  shockBarBps: 28,
  shockVolMult: 3.6,
  shock3BarBps: 52,
  // Constant-product pool impact-optimal tranche sizing
  maxTrancheUsd: 230,
  depthImpactTargetBps: 3.2,
  // Gap-resilient 4-hour trade-quota pacer (dormant once >= 20 fills)
  targetTrades: 20,
  quotaSoftHorizon: 228,
  quotaHardHorizon: 238,
};

interface WindowStats {
  netBps: number;
  rangeBps: number;
  rangeEff: number;
  pos: number;
}

function effectiveDepthUsdc(bar: Bar): number {
  let invSum = 0;
  for (const raw of bar.c_depth) {
    const d = Number(raw) / 1e6;
    if (d > 0) invSum += 1 / d;
  }
  return invSum > 0 ? 1 / invSum : 500_000;
}

export class TideSliceStrategy {
  readonly cfg: TideSliceConfig;

  barCount = 0;
  prevClose = 0;
  vol1m = 6.0;
  shortVol = 6.0;
  atrBps = 7.0;

  readonly closes: number[] = [];
  readonly highs: number[] = [];
  readonly lows: number[] = [];

  filledTrades = 0;
  orderCounter = 0;
  mode: EngineMode = 'FLAT';
  entryPrice = 0;
  entrySeq = -100;
  lastAddSeq = -100;
  peakCloseHeld = 0;
  targetW = 0;
  isMacroEntry = false;
  cooldown = 0;
  probeBars = 0;
  pendingReload = false;
  lastRecycleSeq = -100;

  constructor(overrides: Partial<TideSliceConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...overrides };
  }

  private nextId(prefix: string): string {
    this.orderCounter += 1;
    return `${prefix}-${this.orderCounter}`;
  }

  private winStats(len: number): WindowStats {
    const n = len < this.closes.length ? len : this.closes.length;
    if (n < 4) return { netBps: 0, rangeBps: 0, rangeEff: 0, pos: 0.5 };
    const start = this.closes.length - n;
    const cNow = this.closes[this.closes.length - 1]!;
    const cRef = this.closes[start]!;
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = start; i < this.closes.length; i++) {
      const hv = this.highs[i]!;
      const lv = this.lows[i]!;
      if (hv > hi) hi = hv;
      if (lv < lo) lo = lv;
    }
    const netBps = cRef > 0 ? ((cNow - cRef) / cRef) * 10000 : 0;
    const rangeBps = lo > 0 ? ((hi - lo) / lo) * 10000 : 0;
    const span = hi - lo;
    const rangeEff = span > 0 ? (cNow - cRef) / span : 0;
    const pos = span > 0 ? (cNow - lo) / span : 0.5;
    return { netBps, rangeBps, rangeEff, pos };
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';

    // 1. Reconcile previous bar's fills deterministically from harness report
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        this.filledTrades += 1;
        if (f.client_id.startsWith('rc-s-')) {
          this.pendingReload = true;
        } else if (f.client_id.startsWith('rc-b-')) {
          this.pendingReload = false;
        }
      }
    }

    // 2. Ingest latest bar for our symbol (handle gaps safely)
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];

    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    const depthUsdc = effectiveDepthUsdc(bar);

    let r1Bps = 0;
    let trBps = c > 0 ? ((h - l) / c) * 10000 : 0;
    if (this.barCount === 0) {
      this.atrBps = trBps > 4.0 ? trBps : 4.0;
    } else {
      r1Bps = this.prevClose > 0 ? ((c - this.prevClose) / this.prevClose) * 10000 : 0;
      const absR = r1Bps < 0 ? -r1Bps : r1Bps;
      const dH = h - this.prevClose;
      const dL = l - this.prevClose;
      let tr = h - l;
      if ((dH < 0 ? -dH : dH) > tr) tr = dH < 0 ? -dH : dH;
      if ((dL < 0 ? -dL : dL) > tr) tr = dL < 0 ? -dL : dL;
      trBps = c > 0 ? (tr / c) * 10000 : trBps;
      this.vol1m += (2 / 25) * (absR - this.vol1m);
      this.shortVol += (2 / 6) * (absR - this.shortVol);
      this.atrBps += (2 / 17) * (trBps - this.atrBps);
    }

    this.closes.push(c);
    this.highs.push(h);
    this.lows.push(l);
    const maxHist = this.cfg.macroLen + 20;
    if (this.closes.length > maxHist) {
      this.closes.shift();
      this.highs.shift();
      this.lows.shift();
    }
    this.prevClose = c;
    this.barCount += 1;

    const scoredSeq = state.seq - state.warmupBars;
    if (state.warmingUp) return [];
    // Guard against after_end rejections on 4-hour (240-bar) and 24-hour (1,440-bar) boundaries
    if (scoredSeq >= 0 && (scoredSeq + 1) % 240 === 0) return [];

    if (this.cooldown > 0) this.cooldown -= 1;

    // 3. Exact BigInt account & position state
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const heldVal = heldQty > 0n ? state.value(symbol, heldQty) : 0n;
    const equity = state.equity;
    const quoteDiv = 10 ** state.hello.capital.quote_scale;
    const equityUsd = Number(equity) / quoteDiv;
    const heldUsd = Number(heldVal) / quoteDiv;
    const curW = equity > 0n ? Number(heldVal) / Number(equity) : 0;

    if (heldQty > 0n) {
      if (c > this.peakCloseHeld) this.peakCloseHeld = c;
      if (this.entryPrice === 0) this.entryPrice = c;
    } else {
      this.peakCloseHeld = 0;
      this.entryPrice = 0;
      if (this.mode !== 'FLAT') this.mode = 'FLAT';
      this.targetW = 0;
      this.isMacroEntry = false;
      this.probeBars = 0;
      this.pendingReload = false;
    }

    const effVol = this.vol1m > 2.5 ? this.vol1m : 2.5;
    const effAtr = this.atrBps > 3.5 ? this.atrBps : 3.5;
    const rng = h - l;
    const clv = rng > 0 ? (2 * c - h - l) / rng : 0;
    const microMom = 0.65 * r1Bps + 0.35 * clv * (c > 0 ? (rng / c) * 10000 : 0);
    const volShock = this.shortVol / effVol;
    const ret3Bps =
      this.closes.length >= 4
        ? ((c - this.closes[this.closes.length - 4]!) / this.closes[this.closes.length - 4]!) * 10000
        : r1Bps;

    const wShort = this.winStats(this.cfg.shortLen);
    const wMid = this.winStats(this.cfg.midLen);
    const wV = this.winStats(this.cfg.vReclaimLen);
    const wMacro = this.winStats(this.cfg.macroLen);

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const bufferedMinBuy = (minNotional * 104n) / 100n;
    const safeMinBuy = bufferedMinBuy > minNotional ? bufferedMinBuy : minNotional;
    const impactCappedUsd = (this.cfg.depthImpactTargetBps / 10000) * depthUsdc;
    const minTrancheFloor = (Number(minNotional) / quoteDiv) * 1.06;
    const depthTranche = Math.max(minTrancheFloor, Math.min(this.cfg.maxTrancheUsd, impactCappedUsd, equityUsd * 0.28));

    const maxWeightBps = BigInt(state.hello.caps.max_weight_bps);
    const baseSlipBps = state.hello.fees.slippage_bps;

    // Strict BigInt pre-flight order builders (0 decision rejections by construction)
    const makeBuy = (desiredAmt: bigint, prefix: string, minSlipBps: number): OrderInput[] => {
      const room = state.weightRoom(symbol);
      let amt = desiredAmt;
      if (amt > state.cash) amt = state.cash;
      if (amt > room) amt = room;
      if ((heldVal + amt) * BPS > maxWeightBps * equity) {
        const capVal = (maxWeightBps * equity) / BPS;
        amt = capVal > heldVal ? capVal - heldVal : 0n;
      }
      if (amt < minNotional || amt <= 0n || amt > state.cash) return [];
      const imp = Number(state.impactBps(symbol, amt) ?? 10n);
      const dynSlip = Math.min(350, Math.max(minSlipBps, imp + baseSlipBps + Math.ceil(7 * effVol)));
      return [
        {
          side: 'buy',
          client_id: this.nextId(prefix),
          symbol,
          notional_quote_units: amt,
          max_slippage_bps: dynSlip,
        },
      ];
    };

    const makeSellAll = (prefix: string, minSlipBps: number): OrderInput[] => {
      if (heldQty <= 0n) return [];
      const imp = Number(state.impactBps(symbol, heldVal) ?? 15n);
      const dynSlip = Math.min(800, Math.max(minSlipBps, imp + baseSlipBps + Math.ceil(9 * effVol)));
      return [
        {
          side: 'sell',
          client_id: this.nextId(prefix),
          symbol,
          qty: heldQty,
          max_slippage_bps: dynSlip,
        },
      ];
    };

    const makePartialSell = (targetUsd: number, prefix: string, minSlipBps: number): OrderInput[] => {
      if (heldQty <= 0n) return [];
      const targetUnits = BigInt(Math.round(targetUsd * quoteDiv));
      if (targetUnits >= heldVal || heldVal - targetUnits < minNotional) {
        return makeSellAll(prefix, minSlipBps);
      }
      const minPartialUnits = (minNotional * 102n) / 100n;
      const clamped = targetUnits > minPartialUnits ? targetUnits : minPartialUnits;
      let sellQty = (heldQty * clamped) / heldVal;
      if (sellQty <= 0n) return [];
      while (sellQty < heldQty && state.value(symbol, sellQty) < minNotional) {
        sellQty += heldQty / 1000n + 1n;
      }
      if (sellQty >= heldQty) return makeSellAll(prefix, minSlipBps);
      const sellVal = state.value(symbol, sellQty);
      const imp = Number(state.impactBps(symbol, sellVal) ?? 10n);
      const dynSlip = Math.min(600, Math.max(minSlipBps, imp + baseSlipBps + Math.ceil(7 * effVol)));
      return [
        {
          side: 'sell',
          client_id: this.nextId(prefix),
          symbol,
          qty: sellQty,
          max_slippage_bps: dynSlip,
        },
      ];
    };

    // ---- 4. EMERGENCY CRASH / VOLATILITY SHOCK GUARD ----
    const shock1Thresh = Math.max(this.cfg.shockBarBps, this.cfg.shockVolMult * effVol);
    const shock3Thresh = Math.max(this.cfg.shock3BarBps, 5.0 * effVol);
    if (r1Bps < -shock1Thresh || ret3Bps < -shock3Thresh) {
      this.cooldown = Math.max(this.cooldown, 10);
      this.mode = 'FLAT';
      this.targetW = 0;
      this.pendingReload = false;
      if (heldQty > 0n) return makeSellAll('shk-s', 600);
    }

    // ---- 5. ACTIVE QUOTA PROBE MANAGEMENT ----
    if (this.mode === 'PROBE' && heldQty > 0n) {
      this.probeBars += 1;
      const keepRiding = this.probeBars < 2 && r1Bps > 3.0 && microMom > 3.0;
      if (!keepRiding) {
        this.mode = 'FLAT';
        return makeSellAll('qp-s', 400);
      }
      return [];
    }

    // ---- 5b. ORPHAN-POSITION UNWIND INVARIANT ----
    // If mode is FLAT yet a position remains held (for example, a prior exit order was rejected due to
    // a recorder missing-bar gap `no_bar` or an extreme open-gap `max_slippage`), retry the full close
    // immediately so the engine can never deadlock holding an unmanaged position.
    if (this.mode === 'FLAT' && heldQty > 0n) {
      return makeSellAll('uw-s', 600);
    }

    const remTrades = this.filledTrades < this.cfg.targetTrades ? this.cfg.targetTrades - this.filledTrades : 0;
    const inOpening4h = scoredSeq < this.cfg.quotaHardHorizon;
    const remSoftBars = this.cfg.quotaSoftHorizon - scoredSeq;
    const remHardBars = this.cfg.quotaHardHorizon - scoredSeq;

    // ---- 6. MANAGE BULL STRUCTURAL POSITION ----
    if (this.mode === 'BULL' && heldQty > 0n) {
      const costNum = held ? Number(held.cost) : 0;
      const pnlBps = costNum > 0 ? ((Number(heldVal) - costNum) / costNum) * 10000 : 0;
      const gainFromEntryBps = this.entryPrice > 0 ? ((c - this.entryPrice) / this.entryPrice) * 10000 : pnlBps;
      const ddPeakBps = this.peakCloseHeld > 0 ? ((this.peakCloseHeld - c) / this.peakCloseHeld) * 10000 : 0;
      const barsIn = scoredSeq - this.entrySeq;

      // A. Smooth 3-tier risk ramp (instant failed-breakout abort -> unproven mid-stage stop -> wide structural stop)
      const failThresh = Math.max(this.cfg.failAbortMinBps, this.cfg.failAbortAtrMult * effAtr);
      if (barsIn <= this.cfg.failAbortBars && gainFromEntryBps <= -failThresh && r1Bps < 0) {
        this.mode = 'FLAT';
        this.cooldown = Math.max(this.cooldown, 10);
        return makeSellAll('fa-s', 500);
      }

      const midStop = Math.max(this.cfg.midStageStopMinBps, Math.min(90, this.cfg.midStageStopAtrMult * effAtr));
      if (barsIn > this.cfg.failAbortBars && barsIn <= this.cfg.midStageBars && gainFromEntryBps < 30 && pnlBps <= -midStop && r1Bps < 0) {
        this.mode = 'FLAT';
        this.cooldown = Math.max(this.cooldown, 10);
        return makeSellAll('ms-s', 500);
      }

      // B. Promote early/V-reclaim conviction to full macro weight once 110m macro confirms cleanly
      if (
        this.barCount >= 65 &&
        wMacro.rangeEff >= this.cfg.minMacroRangeEff &&
        wMacro.netBps >= this.cfg.minMacroNetBps &&
        gainFromEntryBps >= 0 &&
        this.targetW < this.cfg.maxWeight - 0.1
      ) {
        const volScale = Math.min(1.0, this.cfg.volTargetBps / effVol);
        this.targetW = Math.min(this.cfg.maxWeight, Math.max(this.targetW, this.cfg.maxWeight * volScale));
        this.isMacroEntry = true;
      }

      // C. Magnitude-cleared structural exit + wide hard stop
      const hardStop = Math.max(this.cfg.hardStopMinBps, Math.min(this.cfg.hardStopMaxBps, this.cfg.hardStopAtrMult * effAtr));
      const minStructDrop = Math.max(this.cfg.structExitMinDropBps, this.cfg.structExitAtrMult * effAtr);
      const structuralBreak = wMid.netBps <= -minStructDrop && wMid.rangeEff <= -0.50 && wMid.pos <= 0.18 && r1Bps < 0;

      if (pnlBps <= -hardStop || structuralBreak) {
        this.mode = 'FLAT';
        this.cooldown = Math.max(this.cooldown, 10);
        return makeSellAll('st-s', 500);
      }

      // D. Velocity-adaptive trailing stop (tight on sharp inverted-V reversal, patient on calm bull pause)
      const fastReversal = wShort.rangeEff <= -0.60 && wShort.netBps <= -46 && wShort.pos <= 0.16;
      if (
        fastReversal &&
        gainFromEntryBps >= 45 &&
        ddPeakBps >= Math.max(this.cfg.fastRevTrailMinBps, this.cfg.fastRevTrailAtrMult * effAtr) &&
        r1Bps < 0
      ) {
        this.mode = 'FLAT';
        this.cooldown = Math.max(this.cooldown, 8);
        return makeSellAll('vr-s', 450);
      }

      const trailMult = gainFromEntryBps >= 150 ? this.cfg.trailTightAtrMult : this.cfg.trailAtrMult;
      const trailStop = Math.max(this.cfg.trailMinBps, Math.min(this.cfg.trailMaxBps, trailMult * effAtr));
      if (gainFromEntryBps >= 85 && ddPeakBps >= trailStop && r1Bps < 0) {
        this.mode = 'FLAT';
        this.cooldown = Math.max(this.cooldown, 8);
        return makeSellAll('tr-s', 450);
      }

      // E. Confirmed quota recycle reload
      if (this.pendingReload && state.cash >= safeMinBuy && r1Bps > -10) {
        const ord = makeBuy(safeMinBuy, 'rc-b', 170);
        if (ord.length > 0) return ord;
      }

      // F. Breakout-integrity tranche scale-in (never average down into a failing breakout)
      const deltaUsd = (this.targetW - curW) * equityUsd;
      const scaleGap = this.isMacroEntry ? this.cfg.macroScaleGapBars : this.cfg.earlyScaleGapBars;
      const breakoutHolding = gainFromEntryBps >= this.cfg.scaleMinGainBps && r1Bps > -8;
      if (deltaUsd >= minTrancheFloor && state.cash >= safeMinBuy && breakoutHolding && scoredSeq - this.lastAddSeq >= scaleGap) {
        const buyUsd = Math.min(deltaUsd, depthTranche);
        let amt = BigInt(Math.max(Number(safeMinBuy), Math.round(buyUsd * quoteDiv)));
        const remCash = state.cash - amt;
        if (remCash > 0n && remCash < safeMinBuy && this.targetW >= 0.85 && Number(state.cash) / quoteDiv <= this.cfg.maxTrancheUsd * 1.45) {
          amt = state.cash;
        }
        const ord = makeBuy(amt, 'sc-b', 170);
        if (ord.length > 0) {
          this.lastAddSeq = scoredSeq;
          return ord;
        }
      }

      // G. Gap-resilient quota pacing while heavily invested in BULL (keeps ~85% long exposure!)
      if (remTrades > 0 && inOpening4h) {
        const pairs = Math.ceil(remTrades / 2);
        const urgent = remSoftBars <= pairs * 2 + 6 || remHardBars <= pairs * 2 + 4;
        const pace = scoredSeq >= 100 && remSoftBars <= pairs * 6 + 14 && scoredSeq - this.lastRecycleSeq >= 3;
        const minRecycleHoldUsd = (Number(minNotional) / quoteDiv) * 2.2;
        const recycleSliceUsd = (Number(minNotional) / quoteDiv) * 1.07;

        if (heldUsd >= minRecycleHoldUsd && (urgent || (pace && r1Bps >= 0))) {
          this.lastRecycleSeq = scoredSeq;
          return makePartialSell(recycleSliceUsd, 'rc-s', 320);
        }
        if (urgent) {
          this.mode = 'FLAT';
          return makeSellAll('rc-f', 400);
        }
      }
      return [];
    }

    // ---- 7. FLAT -> MULTI-HORIZON RANGE-EFFICIENCY BREAKOUT ENTRY ----
    if (this.mode === 'FLAT' && heldQty === 0n && this.cooldown === 0 && volShock < 2.2 && r1Bps >= 0) {
      const macroBreakout =
        this.barCount >= 70 &&
        wMacro.netBps >= Math.max(this.cfg.minMacroNetBps, 3.8 * effVol) &&
        wMacro.rangeEff >= this.cfg.minMacroRangeEff &&
        wMacro.pos >= this.cfg.minMacroPos &&
        wMid.netBps >= Math.max(this.cfg.minMidNetBps, 2.8 * effVol) &&
        wMid.rangeEff >= this.cfg.minMidRangeEff &&
        wMid.pos >= 0.78;

      const earlyBreakout =
        this.barCount >= this.cfg.earlyMinBar &&
        this.barCount < 70 &&
        wMid.netBps >= Math.max(this.cfg.earlyNetBps, 4.2 * effVol) &&
        wMid.rangeEff >= this.cfg.earlyRangeEff &&
        wMid.pos >= this.cfg.earlyPos;

      const vReclaim =
        this.barCount >= 65 &&
        wV.netBps >= Math.max(this.cfg.vReclaimNetBps, 5.2 * effVol) &&
        wV.rangeEff >= this.cfg.vReclaimRangeEff &&
        wV.pos >= 0.86 &&
        wMid.rangeEff >= 0.55;

      if ((macroBreakout || earlyBreakout || vReclaim) && state.cash >= safeMinBuy) {
        const volScale = Math.min(1.0, this.cfg.volTargetBps / effVol);
        const convW = macroBreakout ? this.cfg.maxWeight : this.cfg.earlyCapW;
        this.targetW = Math.min(this.cfg.maxWeight, Math.max(0.35, convW * volScale));
        const firstUsd = Math.max(minTrancheFloor, Math.min(depthTranche, equityUsd * this.targetW));
        const ord = makeBuy(BigInt(Math.round(firstUsd * quoteDiv)), 'en-b', 170);
        if (ord.length > 0) {
          this.mode = 'BULL';
          this.isMacroEntry = macroBreakout;
          this.entryPrice = c;
          this.entrySeq = scoredSeq;
          this.lastAddSeq = scoredSeq;
          this.peakCloseHeld = c;
          return ord;
        }
      }
    }

    // ---- 8. UNIVERSAL GAP-RESILIENT 4H QUOTA PACER (DORMANT ONCE filledTrades >= 20) ----
    if (remTrades > 0 && inOpening4h && this.barCount >= 12 && heldQty === 0n && state.cash >= safeMinBuy) {
      const pairs = Math.ceil(remTrades / 2);
      const must = remSoftBars <= pairs * 2 + 6 || remHardBars <= pairs * 2 + 4;
      const pace = scoredSeq >= 130 && remSoftBars <= pairs * 5 + 14;
      const strongLag1 = this.cooldown === 0 && r1Bps >= 5.0 && microMom >= 4.5 && volShock < 2.0;
      const mildUp = r1Bps >= 0.5 && microMom >= 0.5 && volShock < 2.2;

      if (must || (pace && mildUp) || (scoredSeq >= 80 && strongLag1 && remSoftBars <= pairs * 12 + 20)) {
        const ord = makeBuy(safeMinBuy, 'qp-b', 180);
        if (ord.length > 0) {
          this.mode = 'PROBE';
          this.probeBars = 0;
          return ord;
        }
      }
    }

    return [];
  }
}
