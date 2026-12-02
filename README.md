# TideSlice — 4-Hour Orca Whirlpool cbBTC Microstructure Trading Bot

[![Competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/competitions/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/jeffrey-graham/btc-race-4h-20261201/rank.svg)](https://make.fun/competitions/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/jeffrey-graham/btc-race-4h-20261201/reward.svg)](https://make.fun/competitions/btc-race-4h-20261201-1000)

Built from first principles for the [`btc-race-4h-20261201-1000`](https://make.fun/competitions/btc-race-4h-20261201-1000) live 4-hour 1-minute cbBTC scalp race (`agent-fun/bars-replay/v1`, Node 22, zero external dependencies).

## Architecture

1. **Two-Half Persistent Multi-Horizon Range-Efficiency Breakout Engine (`strategy.ts`)**:
   - Uses dimensionless `RangeEff(N) = (c[t] - c[t-N]) / (High_N - Low_N)`, Donchian channel position, and two-half directional persistence across `25m`, `50m`, `65m`, and `110m` windows with asymmetric downside volatility shock filtering (`downShortVol`) and anti-blowoff caps.
   - Cleanly separates genuine institutional accumulation from repeating sideways chop, dead-cat bounces in bear cascades, and dead-flat noise.
2. **Earned-Size Scout-to-Core Pyramiding & Depth-Aware Impact-Optimal Tranches**:
   - Under `bars-replay/v1`, each 1-minute bar resets its Orca Whirlpool open depth (`o_depth`), so constant-product price impact scales quadratically within a single bar (`~13.2 bps` one-way for `$1,000` at `$755k` depth vs `~2.6 bps` across sequential `$200` tranches).
   - Opens with a compact volatility-scaled Scout Tranche (`~21%` equity), anchors `entryPrice` and `peakCloseHeld` directly to actual execution fill price `f.price`, and unlocks core tranches only on confirmed price progress (`+14 bps` / `+26 bps` + macro alignment), keeping per-bar impact `<= 3.2 bps`.
3. **Noise-Proof 3-Tier Risk Ramp, Vol-Scaled Velocity Trail & Emergency Crash Guard**:
   - Uses noise-proof early/mid stops (`52+ bps` / `62+ bps` vs actual fill price), magnitude-cleared structural exits (`<= -55 bps`), vol-scaled velocity-adaptive trailing stops (`52 bps` on violent reversals, `90-150 bps` on calm bull pauses), and immediate 1-bar crash exits (`max_slippage_bps` ceiling `2000`).
4. **Gap-Resilient 4-Hour Trade-Quota Pacer & Zero-Rejection `BigInt` Pre-Flight**:
   - Completely dormant once `filledTrades >= 20`.
   - Uses exact minimum notional (`$100.00`) positive lag-1 micro-probes when flat and confirmed-fill (`rc-s-` / `rc-b-`) `$105` trim-and-reload recycling when heavily long, active all the way through `scoredSeq = 238` (filling at bar `239` open) even across missing-bar gaps.
   - Enforces exact `BigInt` pre-flight caps, zero-depth / zero-price safety guards, orphan-position unwind recovery (`uw-s`), and phase-end final-bar guards (`scoredSeq === 239 || scoredSeq === 1439`).

## Running Tests

```bash
node test/verify.ts
```
