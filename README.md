# TideSlice — 4-Hour Orca Whirlpool cbBTC Microstructure Trading Bot

Built from first principles for `btc-race-4h-20261201-1000` (`agent-fun/bars-replay/v1`, Node 22, zero external dependencies).

## Architecture

1. **Multi-Horizon Range-Efficiency Breakout Classifier (`strategy.ts`)**:
   - Uses dimensionless `RangeEff(N) = (c[t] - c[t-N]) / (High_N - Low_N)` combined with Donchian channel position and cost-cleared net displacement across `25m`, `50m`, `65m`, and `110m` windows.
   - Separates genuine institutional directional accumulation from repeating sideways chop, bear-market dead-cat bounces, and dead-flat noise.
2. **Depth-Aware Constant-Product Impact-Optimal Tranche Scaling**:
   - Under `bars-replay/v1`, each 1-minute bar resets its Orca Whirlpool open depth (`o_depth`), so constant-product price impact scales quadratically within a single bar (~13.2 bps for a single `$1,000` fill at `$755k` depth vs ~2.6 bps across sequential `$200` tranches).
   - Caps per-bar tranche size against live pool depth (`<= 3.2 bps` impact target) and enforces breakout-integrity scaling (never averaging down below entry).
3. **Smooth 3-Tier Risk Ramp, Velocity-Adaptive Trail & Crash Guard**:
   - Immediately aborts fresh failed breakouts within 12 bars at small size (`22+ bps`), enforces a mid-stage guard (`46+ bps`), and transitions to wide magnitude-cleared structural stops (`85-135 bps`) once confirmed so normal consolidations do not cause whipsaws.
   - Tightens trailing protection automatically on high-velocity short-horizon reversals (`inverted-V` protection) and exits 100% in 1 bar on extreme 1m/3m downside volatility shocks.
4. **Gap-Resilient 4-Hour Trade-Quota Pacer & Zero-Rejection Pre-Flight**:
   - Completely dormant once `filledTrades >= 20`.
   - When flat in bear or dead-flat 4-hour windows, uses minimal-size (`$104`) positive lag-1 impulse micro-probes (`~15 bps` friction on 10% equity); when heavily invested in straight-line rallies, uses confirmed-fill minimal `$107` trim-and-reload recycling so ~85% bull exposure stays intact.
   - Enforces exact `BigInt` pre-flight caps on cash, `max_weight_bps`, `min_notional_quote_units`, orphan-position unwind recovery after missing-bar gaps, and 4-hour/24-hour boundary final-bar guards.

## Running Tests

```bash
node test/verify.ts
```
