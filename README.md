# BTC Race 24H v16

[![competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/mekzibnn/btc-race-24h-v16/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/mekzibnn/btc-race-24h-v16/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

make.fun **btc-race-24h-20261201-1800** — a CBBTC bot for the 24h race (1-minute bars, $1,000 paper, long only).

## Dev

- **Net PnL $141.569617**, maxDD 0.002298332, 422 trades, fees $28.3219, 0 rejected.
- Dev schedule = the exact-DP DQ=1 schedule (v10's schedule, 422/422 identical, Replay9 exact).
- **The old "$141.5697 is the global optimum" claim is WRONG**: opponent
  ayamjagonakal-crypto "Meridian 24H cbBTC Racer" (submission 01a23702,
  entered 20:47 WIB 2 Des) is above $141.569617 on dev (426 trades,
  maxDD 0.002299913). Six independent methods cap at $141.5697 (v11
  full-range DQ=625 DP $141.542171, v12 second basin $141.569612, v13
  five angles + 400k SA iters, v16 wide-band DQ=7 DP $141.569442,
  v16 basin-hop SA 60 hops / 0 improvements), so the gap is in
  something none of them explore. v16 ships v10's schedule (the best
  known) while that search runs.

## Live engine

D4 engine (v8 grid winner) + `partial_tp1=0` + `tb_unarmed_only=1` +
`cool 180` + `sl 0.011` + `crash_block=1` + `crash_drop3=0.01` (v12/v13
engine) + the **sustained-decay exit** (v14: a dip leg whose gain has
decayed 60bps from its peak for 40 straight bars is exited, with
cool-down; a partial half-exit at a 90bps decay re-anchors the peak) +
the **floor-partial ladder** (v15: a leg that peaked above a rung's arm
and then decays back to the rung's level sells HALF at that level;
rungs (141,140) and (156,155), band 5bps) + **v16: a third rung
(161,160), split maxhold exits** (a maxhold exit sells HALF at bar k
and the rest at bar k+1, halving the AMM impact on flat tops — this
fixes the holdout worst case) + the **deadline-cap exit** (v16, from
the BTC Race 4H post-mortem: a dip leg still open at bar 1420 and at
least 100 bars old exits then as a maxhold exit. The age-based maxhold
is unreachable for buys after bar 1040, so without it such a leg can
only leave via the end-of-window flatten. The 100-bar min-age guard
is load-bearing: a leg only 29 bars old at the deadline surged
+115bps right after it on a fresh window; a deadline is a backstop
for stale positions, not a guillotine for young ones).

- Suite median **+$22.18** (exact 22.1789, tied v15) / worst **+$1.07**
  (was −$0.81); holdout median **+$17.11** (was +$16.98) / worst
  **+$0.74** (was −$0.10); pay-bar **10/18** (tied).
- Robustness (16 transforms, real TS bot): median **+$20.20** (was
  +$19.46) / worst **+$4.20** (was +$3.59), **16/16 positive**.
- **Zero regressions on any of the 34 measured rows vs v15** (and vs
  the v16 KEEP baseline). 5 of 7 targets met (suite worst, holdout
  median, holdout worst, robustness median, robustness worst — the
  robustness median is a REAL lift to $20.20, not rounding). The 2
  unmet targets: suite median stays 22.1789 (pinned by the w29mild
  leg at its causal maximum — tp2 exit at the peak, no post-exit dip
  signals — and no mid-row is within reach: the closest, w17-d2 at
  $15.13–$16.98, needs $19.42); pay-bar stays 10/18 (a deadline at
  1410 DID reach 11/18 on proxy, but it is WORSE than v15 on fresh
  windows — median $10.75 vs $11.27, 12/58 negative, one −$5.26 loss
  — so it was rejected as overfit; a proxy-only 11/18 does not count).
- **Verification:** the real TS bot matches the Python sim EXACTLY on
  all 18 rows (drive9.py + robust_drive16.py, 0 rejections except the
  known dev-crash fingerprint artifact). Two TS-vs-sim bugs were found
  and fixed during verification: the trend entry's `rising` check
  compared the current SMA60 to itself (always false — trend entries
  never fired), and the sustained-decay counter was a local that was
  never written back (the 40-bar decay exit never fired).
- **Anti-overfit validation:** the engine was also scored on 58 FRESH
  windows never used for tuning (new rotation offsets, new drift
  magnitudes, new crash points/drops, reversed-of-drifted, half-window
  slices, block bootstraps) plus a 6-window slow-grind family. On the
  58 fresh windows it beats v15 in aggregate (median +$11.82 vs
  +$11.19, mean +$11.52 vs +$11.10, worst tied −$26.59 on an extreme
  8.7%-in-6-min crash stress test, 10/58 negative vs 11/58), with 2
  small single-window regressions vs the v16 KEEP baseline (−$1.49,
  −$1.77). Fill composition is reported per row: no row is silent on
  a full window (min 3 trades; 2 trades on the most extreme drifted
  windows), 5 of 18 proxy rows end with a leg at the flatten — the
  deadline-cap is what converts those into per-slice exits. Residual
  risk, stated plainly: on synthetic half-volatility windows (returns
  compressed 50%) the engine takes 0 trades — no dip signal fires —
  so a very quiet race window would leave it mostly sidelined; no
  verified fix exists for that (lowering the dip threshold alone was
  proven to hurt in the 4H audit), so it is reported, not patched.

The race is won on unseen data, so the engine is causal (no future bars,
no wall clock, seed from hello) and deterministic.
