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
  minMidPos: number;
  vReclaimNetBps: number;
  vReclaimRangeEff: number;
  vMacroNetMin: number;
  vMacroPosMin: number;
  maxWeight: number;
  scoutWeight: number;
  earlyCapW: number;
  volTargetBps: number;
  unlockStep1Bps: number;
  unlockStep2Bps: number;
  scaleGapBars: number;
  earlyStopBars: number;
  earlyStopMinBps: number;
  earlyStopAtrMult: number;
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
  // Cost-cleared, two-half persistent Range-Efficiency breakout thresholds
  earlyMinBar: 40,
  earlyNetBps: 50,
  earlyRangeEff: 0.66,
  earlyPos: 0.84,
  minMacroNetBps: 42,
  minMacroRangeEff: 0.44,
  minMacroPos: 0.72,
  minMidNetBps: 16,
  minMidRangeEff: 0.30,
  minMidPos: 0.62,
  vReclaimNetBps: 64,
  vReclaimRangeEff: 0.60,
  vMacroNetMin: -15,
  vMacroPosMin: 0.58,
  // Earned-size scout-to-core conviction & volatility targeting
  maxWeight: 0.96,
  scoutWeight: 0.21,
  earlyCapW: 0.40,
  volTargetBps: 12.0,
  unlockStep1Bps: 14,
  unlockStep2Bps: 26,
  scaleGapBars: 3,
  // Noise-proof 3-tier protective stop ramp (evaluated on gainFromEntryBps vs actual fill price)
  earlyStopBars: 15,
  earlyStopMinBps: 52,
  earlyStopAtrMult: 4.8,
  midStageBars: 40,
  midStageStopMinBps: 62,
  midStageStopAtrMult: 5.5,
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
  // Crash / downside macro volatility shock protection
  shockBarBps: 28,
  shockVolMult: 3.6,
  shock3BarBps: 52,
  // Constant-product pool impact-optimal tranche sizing
  maxTrancheUsd: 230,
  depthImpactTargetBps: 3.2,
  // Gap-resilient 4-hour trade-quota pacer (dormant once >= 20 fills; hard horizon 239 includes bar 238)
  targetTrades: 20,
  quotaSoftHorizon: 228,
  quotaHardHorizon: 239,
};

interface WindowStats {
  netBps: number;
  rangeBps: number;
  rangeEff: number;
  pos: number;
}

/**
 * Effective series constant-product pool depth in USDC.
 * Returns 0 (illiquid) if any hop depth is missing, non-finite, or <= 0.
 */
function effectiveDepthUsdc(bar: Bar | undefined): number {
  if (bar === undefined || !Array.isArray(bar.c_depth) || bar.c_depth.length === 0) return 0;
  let invSum = 0;
  for (const raw of bar.c_depth) {
    const d = Number(raw) / 1e6;
    if (!Number.isFinite(d) || d <= 0) return 0;
    invSum += 1 / d;
  }
  return invSum > 0 ? 1 / invSum : 0;
}

/**
 * Safe wrapper around state.impactBps that guards against zero-depth BigInt division crashes
 * without modifying the vendored SDK shim.
 */
function safeImpactBps(state: BarsState, symbol: string, amt: bigint, fallback: number): number {
  const depth = state.depthAt(symbol);
  if (depth === null || depth.length === 0 || depth.some((d) => d <= 0n)) return fallback;
  const imp = state.impactBps(symbol, amt);
  return imp === null ? fallback : Number(imp);
}

export class TideSliceStrategy {
  readonly cfg: TideSliceConfig;

  barCount = 0;
  prevClose = 0;
  vol1m = 6.0;
  shortVol = 6.0;
  downShortVol = 3.0;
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
  pendingReloads = 0;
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

  /**
   * Two-half directional persistence filter: rejects single-spike blowoffs and chop peaks
   * by requiring both the first half and second half of the window to show sustained progress.
   */
  private isPersistentUptrend(len: number): boolean {
    const n = len < this.closes.length ? len : this.closes.length;
    if (n < 6) return false;
    const start = this.closes.length - n;
    const mid = start + Math.floor(n / 2);
    const c0 = this.closes[start]!;
    const cm = this.closes[mid]!;
    const c1 = this.closes[this.closes.length - 1]!;
    if (c0 <= 0 || cm <= 0) return false;
    const firstHalfBps = ((cm - c0) / c0) * 10000;
    const secondHalfBps = ((c1 - cm) / cm) * 10000;
    return firstHalfBps >= -4 && secondHalfBps >= 8;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';

    // 1. Reconcile previous bar's fills deterministically (anchor entryPrice to actual f.price)
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        this.filledTrades += 1;
        if (f.client_id.startsWith('en-b-')) {
          const fillPx = Number(f.price);
          if (Number.isFinite(fillPx) && fillPx > 0) {
            this.entryPrice = fillPx;
            this.peakCloseHeld = fillPx;
          }
        } else if (f.client_id.startsWith('rc-s-')) {
          this.pendingReloads += 1;
        } else if (f.client_id.startsWith('rc-b-')) {
          if (this.pendingReloads > 0) this.pendingReloads -= 1;
        }
      }
    }

    // 2. Sync position state & cooldown BEFORE handling any missing-bar gap
    const scoredSeq = state.seq - state.warmupBars;
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const closeBig = state.close(symbol);
    const heldVal = heldQty > 0n && closeBig !== null && closeBig > 0n ? state.value(symbol, heldQty) : 0n;

    if (heldQty === 0n) {
      this.peakCloseHeld = 0;
      this.entryPrice = 0;
      if (this.mode !== 'FLAT') this.mode = 'FLAT';
      this.targetW = 0;
      this.isMacroEntry = false;
      this.probeBars = 0;
      this.pendingReloads = 0;
    }
    if (!state.warmingUp && this.cooldown > 0) this.cooldown -= 1;

    // 3. Ingest latest bar if present & valid (strictly guard against zero/corrupt prices)
    const rawBar = batch.bars.find((b) => b.symbol === symbol);
    let hasValidBar = false;
    let r1Bps = 0;
    let c = closeBig !== null && closeBig > 0n ? Number(closeBig) : this.prevClose;
    let h = c;
    let l = c;
    let depthUsdc = 0;

    if (rawBar !== undefined) {
      const bo = Number(rawBar.o);
      const bh = Number(rawBar.h);
      const bl = Number(rawBar.l);
      const bc = Number(rawBar.c);
      if (
        Number.isFinite(bo) &&
        Number.isFinite(bh) &&
        Number.isFinite(bl) &&
        Number.isFinite(bc) &&
        bo > 0 &&
        bh > 0 &&
        bl > 0 &&
        bc > 0
      ) {
        hasValidBar = true;
        h = bh;
        l = bl;
        c = bc;
        depthUsdc = effectiveDepthUsdc(rawBar);
        let trBps = ((h - l) / c) * 10000;
        if (this.barCount === 0) {
          this.atrBps = trBps > 4.0 ? trBps : 4.0;
        } else {
          r1Bps = this.prevClose > 0 ? ((c - this.prevClose) / this.prevClose) * 10000 : 0;
          const absR = r1Bps < 0 ? -r1Bps : r1Bps;
          const downR = r1Bps < 0 ? -r1Bps : 0;
          const dH = h - this.prevClose;
          const dL = l - this.prevClose;
          let tr = h - l;
          const absDH = dH < 0 ? -dH : dH;
          const absDL = dL < 0 ? -dL : dL;
          if (absDH > tr) tr = absDH;
          if (absDL > tr) tr = absDL;
          trBps = (tr / c) * 10000;
          this.vol1m += (2 / 25) * (absR - this.vol1m);
          this.shortVol += (2 / 6) * (absR - this.shortVol);
          this.downShortVol += (2 / 6) * (downR - this.downShortVol);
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
      }
    } else if (closeBig !== null && closeBig > 0n) {
      depthUsdc = effectiveDepthUsdc(state.latest.get(symbol));
    }

    if (heldQty > 0n && c > 0) {
      if (c > this.peakCloseHeld) this.peakCloseHeld = c;
      if (this.entryPrice === 0) this.entryPrice = c;
    }

    if (state.warmingUp) return [];
    // Guard ONLY actual phase-end bars (239 for 4h race, 1439 for 24h dev) so orders never reject after_end
    if (scoredSeq === 239 || scoredSeq === 1439) return [];
    // Cannot trade before any valid reference price exists
    if (closeBig === null || closeBig <= 0n) return [];

    const equity = state.equity;
    const quoteDiv = 10 ** state.hello.capital.quote_scale;
    const equityUsd = Number(equity) / quoteDiv;
    const heldUsd = Number(heldVal) / quoteDiv;
    const curW = equity > 0n ? Number(heldVal) / Number(equity) : 0;

    const effVol = this.vol1m > 2.5 ? this.vol1m : 2.5;
    const effAtr = this.atrBps > 3.5 ? this.atrBps : 3.5;
    const rng = h - l;
    const clv = rng > 0 ? (2 * c - h - l) / rng : 0;
    const microMom = 0.65 * r1Bps + 0.35 * clv * (c > 0 ? (rng / c) * 10000 : 0);
    const downVolShock = this.downShortVol / effVol;
    const ref3 = this.closes.length >= 4 ? this.closes[this.closes.length - 4]! : 0;
    const ret3Bps = ref3 > 0 ? ((c - ref3) / ref3) * 10000 : r1Bps;

    const wShort = this.winStats(this.cfg.shortLen);
    const wMid = this.winStats(this.cfg.midLen);
    const wV = this.winStats(this.cfg.vReclaimLen);
    const wMacro = this.winStats(this.cfg.macroLen);

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const quotaBuyAmt = minNotional; // Exact $100 minimum notional for quota probes & reloads
    const safeMinBuy = (minNotional * 104n) / 100n;
    const minTrancheFloor = (Number(minNotional) / quoteDiv) * 1.06;
    const illiquid = depthUsdc <= 0;
    const impactCappedUsd = depthUsdc > 0 ? (this.cfg.depthImpactTargetBps / 10000) * depthUsdc : minTrancheFloor;
    const depthTranche = Math.max(minTrancheFloor, Math.min(this.cfg.maxTrancheUsd, impactCappedUsd, equityUsd * 0.28));

    const maxWeightBps = BigInt(state.hello.caps.max_weight_bps);
    const baseSlipBps = state.hello.fees.slippage_bps;

    // Strict BigInt pre-flight order builders (0 decision rejections by construction; zero-depth & zero-price safe)
    const makeBuy = (desiredAmt: bigint, prefix: string, minSlipBps: number, maxSlipCap = 350): OrderInput[] => {
      if (illiquid) return [];
      const room = state.weightRoom(symbol);
      let amt = desiredAmt;
      if (amt > state.cash) amt = state.cash;
      if (amt > room) amt = room;
      if ((heldVal + amt) * BPS > maxWeightBps * equity) {
        const capVal = (maxWeightBps * equity) / BPS;
        amt = capVal > heldVal ? capVal - heldVal : 0n;
      }
      if (amt < minNotional || amt <= 0n || amt > state.cash) return [];
      const imp = safeImpactBps(state, symbol, amt, 15);
      const dynSlip = Math.min(maxSlipCap, Math.max(minSlipBps, imp + baseSlipBps + Math.ceil(7 * effVol)));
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

    const makeSellAll = (prefix: string, minSlipBps: number, emergency = false): OrderInput[] => {
      if (heldQty <= 0n) return [];
      const imp = safeImpactBps(state, symbol, heldVal, 20);
      const cap = emergency ? 2000 : 800;
      const dynSlip = Math.min(cap, Math.max(minSlipBps, imp + baseSlipBps + Math.ceil(9 * effVol)));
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
      if (heldQty <= 0n || heldVal <= 0n || closeBig <= 0n) return [];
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
      const imp = safeImpactBps(state, symbol, sellVal, 15);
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

    // ---- 4. EMERGENCY CRASH / DOWNSIDE VOLATILITY SHOCK GUARD ----
    if (hasValidBar) {
      const shock1Thresh = Math.max(this.cfg.shockBarBps, this.cfg.shockVolMult * effVol);
      const shock3Thresh = Math.max(this.cfg.shock3BarBps, 5.0 * effVol);
      const isFreshFill = this.mode === 'BULL' && scoredSeq - this.entrySeq === 1 && this.entryPrice > 0;
      const postFillRetBps = isFreshFill ? ((c - this.entryPrice) / this.entryPrice) * 10000 : r1Bps;
      const shockHit = isFreshFill
        ? postFillRetBps < -shock1Thresh
        : r1Bps < -shock1Thresh || ret3Bps < -shock3Thresh;
      if (shockHit) {
        this.cooldown = Math.max(this.cooldown, 10);
        this.mode = 'FLAT';
        this.targetW = 0;
        this.pendingReloads = 0;
        if (heldQty > 0n) return makeSellAll('shk-s', 900, true);
      }
    }

    // ---- 5. ACTIVE QUOTA PROBE MANAGEMENT (runs even on gap batches!) ----
    if (this.mode === 'PROBE' && heldQty > 0n) {
      this.probeBars += 1;
      const keepRiding = hasValidBar && this.probeBars < 2 && r1Bps > 4.0;
      if (!keepRiding) {
        this.mode = 'FLAT';
        return makeSellAll('qp-s', 450);
      }
      return [];
    }

    // ---- 5b. ORPHAN-POSITION UNWIND INVARIANT (runs even on gap batches!) ----
    if (this.mode === 'FLAT' && heldQty > 0n) {
      return makeSellAll('uw-s', 900, true);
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

      if (hasValidBar) {
        // A. Noise-proof 3-tier protective stop ramp (evaluated on gainFromEntryBps vs actual fill price)
        const earlyStop = Math.max(this.cfg.earlyStopMinBps, Math.min(95, this.cfg.earlyStopAtrMult * effAtr));
        if (barsIn <= this.cfg.earlyStopBars && gainFromEntryBps <= -earlyStop && r1Bps < 0) {
          this.mode = 'FLAT';
          this.pendingReloads = 0;
          this.cooldown = Math.max(this.cooldown, 10);
          return makeSellAll('fa-s', 700, true);
        }

        const midStop = Math.max(this.cfg.midStageStopMinBps, Math.min(115, this.cfg.midStageStopAtrMult * effAtr));
        if (
          barsIn > this.cfg.earlyStopBars &&
          barsIn <= this.cfg.midStageBars &&
          gainFromEntryBps < this.cfg.unlockStep2Bps &&
          gainFromEntryBps <= -midStop &&
          r1Bps < 0
        ) {
          this.mode = 'FLAT';
          this.pendingReloads = 0;
          this.cooldown = Math.max(this.cooldown, 10);
          return makeSellAll('ms-s', 700, true);
        }

        // B. Earned-Size Scout-to-Core Promotion (size is earned only on real follow-through!)
        const volScale = Math.min(1.0, this.cfg.volTargetBps / effVol);
        const macroNowOk =
          this.barCount >= 75 &&
          wMacro.rangeEff >= this.cfg.minMacroRangeEff &&
          wMacro.netBps >= this.cfg.minMacroNetBps &&
          this.isPersistentUptrend(this.cfg.macroLen);

        if (gainFromEntryBps >= this.cfg.unlockStep2Bps && macroNowOk) {
          const fullW = Math.min(this.cfg.maxWeight, Math.max(0.70, this.cfg.maxWeight * volScale));
          if (fullW > this.targetW) this.targetW = fullW;
          this.isMacroEntry = true;
        } else if (gainFromEntryBps >= this.cfg.unlockStep1Bps && wShort.netBps > 0) {
          const midCap = this.barCount < 75 ? this.cfg.earlyCapW : 0.56;
          const midW = Math.min(this.cfg.maxWeight, Math.max(this.targetW, midCap * volScale));
          if (midW > this.targetW) this.targetW = midW;
        }

        // C. Magnitude-cleared structural exit + wide hard stop
        const hardStop = Math.max(this.cfg.hardStopMinBps, Math.min(this.cfg.hardStopMaxBps, this.cfg.hardStopAtrMult * effAtr));
        const minStructDrop = Math.max(this.cfg.structExitMinDropBps, this.cfg.structExitAtrMult * effAtr);
        const structuralBreak = wMid.netBps <= -minStructDrop && wMid.rangeEff <= -0.50 && wMid.pos <= 0.18 && r1Bps < 0;

        if (gainFromEntryBps <= -hardStop || structuralBreak) {
          this.mode = 'FLAT';
          this.pendingReloads = 0;
          this.cooldown = Math.max(this.cooldown, 10);
          return makeSellAll('st-s', 800, true);
        }

        // D. Vol-scaled velocity-adaptive trailing stop (tight on sharp reversals, patient on calm pauses)
        const fastRevDrop = Math.max(46, 3.8 * effVol);
        const fastReversal = wShort.rangeEff <= -0.60 && wShort.netBps <= -fastRevDrop && wShort.pos <= 0.16;
        if (
          fastReversal &&
          gainFromEntryBps >= 45 &&
          ddPeakBps >= Math.max(this.cfg.fastRevTrailMinBps, this.cfg.fastRevTrailAtrMult * effAtr) &&
          r1Bps < 0
        ) {
          this.mode = 'FLAT';
          this.pendingReloads = 0;
          this.cooldown = Math.max(this.cooldown, 8);
          return makeSellAll('vr-s', 500);
        }

        const trailMult = gainFromEntryBps >= 150 ? this.cfg.trailTightAtrMult : this.cfg.trailAtrMult;
        const trailStop = Math.max(this.cfg.trailMinBps, Math.min(this.cfg.trailMaxBps, trailMult * effAtr));
        if (gainFromEntryBps >= 85 && ddPeakBps >= trailStop && r1Bps < 0) {
          this.mode = 'FLAT';
          this.pendingReloads = 0;
          this.cooldown = Math.max(this.cooldown, 8);
          return makeSellAll('tr-s', 500);
        }
      }

      // E. Confirmed quota recycle reload (reloads cleanly without blocking on minor dips!)
      if (this.pendingReloads > 0 && state.cash >= quotaBuyAmt) {
        const ord = makeBuy(quotaBuyAmt, 'rc-b', 200);
        if (ord.length > 0) return ord;
      }

      // F. Proof-gated earned-size tranche scaling (unlocks Tranche #2+ only on confirmed +14 bps progress)
      if (hasValidBar) {
        const deltaUsd = (this.targetW - curW) * equityUsd;
        const scalingGate = gainFromEntryBps >= this.cfg.unlockStep1Bps && wShort.netBps > 0 && r1Bps > -6;
        if (
          deltaUsd >= minTrancheFloor &&
          state.cash >= safeMinBuy &&
          scalingGate &&
          scoredSeq - this.lastAddSeq >= this.cfg.scaleGapBars
        ) {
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
      }

      // G. Gap-resilient quota pacing while heavily invested in BULL (keeps ~85% long exposure; works on gap batches)
      if (remTrades > 0 && inOpening4h) {
        const pairs = Math.ceil(remTrades / 2);
        const urgent = remSoftBars <= pairs * 2 + 6 || remHardBars <= pairs * 2 + 2;
        const pace = hasValidBar && scoredSeq >= 100 && remSoftBars <= pairs * 6 + 14 && scoredSeq - this.lastRecycleSeq >= 3;
        const minRecycleHoldUsd = (Number(minNotional) / quoteDiv) * 2.15;
        const recycleSliceUsd = (Number(minNotional) / quoteDiv) * 1.05;

        if (heldUsd >= minRecycleHoldUsd && (urgent || (pace && r1Bps >= 0))) {
          this.lastRecycleSeq = scoredSeq;
          return makePartialSell(recycleSliceUsd, 'rc-s', urgent ? 450 : 320);
        }
        if (urgent) {
          this.mode = 'FLAT';
          this.pendingReloads = 0;
          return makeSellAll('rc-f', 500);
        }
      }
      return [];
    }

    // ---- 7. FLAT -> TWO-HALF PERSISTENT BREAKOUT ENTRY (starts with compact Scout Tranche!) ----
    if (
      hasValidBar &&
      !illiquid &&
      this.mode === 'FLAT' &&
      heldQty === 0n &&
      this.cooldown === 0 &&
      downVolShock < 2.2 &&
      r1Bps >= 0 &&
      r1Bps <= 22 &&
      ret3Bps <= 40
    ) {
      const macroBreakout =
        this.barCount >= 70 &&
        wMacro.netBps >= Math.max(this.cfg.minMacroNetBps, 3.5 * effVol) &&
        wMacro.rangeEff >= this.cfg.minMacroRangeEff &&
        wMacro.pos >= this.cfg.minMacroPos &&
        this.isPersistentUptrend(this.cfg.macroLen) &&
        wMid.netBps >= Math.max(this.cfg.minMidNetBps, 1.6 * effVol) &&
        wMid.rangeEff >= this.cfg.minMidRangeEff &&
        wMid.pos >= this.cfg.minMidPos;

      const earlyBreakout =
        this.barCount >= this.cfg.earlyMinBar &&
        this.barCount < 75 &&
        wMid.netBps >= Math.max(this.cfg.earlyNetBps, 4.2 * effVol) &&
        wMid.rangeEff >= this.cfg.earlyRangeEff &&
        wMid.pos >= this.cfg.earlyPos &&
        this.isPersistentUptrend(this.cfg.midLen);

      const vReclaim =
        this.barCount >= 65 &&
        wV.netBps >= Math.max(this.cfg.vReclaimNetBps, 5.2 * effVol) &&
        wV.rangeEff >= this.cfg.vReclaimRangeEff &&
        wV.pos >= 0.86 &&
        wMid.rangeEff >= 0.55 &&
        wMacro.netBps >= this.cfg.vMacroNetMin &&
        wMacro.pos >= this.cfg.vMacroPosMin &&
        this.isPersistentUptrend(this.cfg.vReclaimLen) &&
        wShort.netBps >= 10;

      if ((macroBreakout || earlyBreakout || vReclaim) && state.cash >= safeMinBuy) {
        const volScale = Math.min(1.0, this.cfg.volTargetBps / effVol);
        const scoutW = Math.max(0.18, Math.min(this.cfg.scoutWeight, this.cfg.scoutWeight * volScale + 0.04));
        this.targetW = scoutW;
        const firstUsd = Math.max(minTrancheFloor, Math.min(depthTranche, equityUsd * scoutW));
        const ord = makeBuy(BigInt(Math.round(firstUsd * quoteDiv)), 'en-b', 170);
        if (ord.length > 0) {
          this.mode = 'BULL';
          this.isMacroEntry = macroBreakout;
          this.entryPrice = c; // overwritten with exact fill price f.price when en-b fills
          this.entrySeq = scoredSeq;
          this.lastAddSeq = scoredSeq;
          this.peakCloseHeld = c;
          return ord;
        }
      }
    }

    // ---- 8. UNIVERSAL GAP-RESILIENT 4H QUOTA PACER (exact $100 notional; dormant once >= 20 fills) ----
    if (remTrades > 0 && inOpening4h && this.barCount >= 12 && heldQty === 0n && state.cash >= quotaBuyAmt) {
      const pairs = Math.ceil(remTrades / 2);
      const must = remSoftBars <= pairs * 2 + 6 || remHardBars <= pairs * 2 + 2;
      const pace = hasValidBar && scoredSeq >= 130 && remSoftBars <= pairs * 5 + 14;
      const strongLag1 = hasValidBar && this.cooldown === 0 && r1Bps >= 5.0 && microMom >= 4.5 && downVolShock < 1.8;
      const mildUp = hasValidBar && r1Bps >= 0.5 && microMom >= 0.5 && downVolShock < 2.0;

      if (must || (pace && mildUp) || (scoredSeq >= 80 && strongLag1 && remSoftBars <= pairs * 12 + 20)) {
        const ord = makeBuy(quotaBuyAmt, 'qp-b', must ? 350 : 180, must ? 500 : 350);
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
