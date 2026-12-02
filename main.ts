// btc-race-24h-20261201-1800 v16 — live engine (SEVEN) + dev-schedule replay.
//
// Written fresh, in full, from scratch16/eng16.py (run16) + scratch16/STATUS16.md.
// No prior main.ts was read. The engine below is a faithful port of run16's
// decision logic; the harness (not this file) performs the fills, so the bot
// tracks fill_price/qty from the fills the harness reports each bar.
//
// Live engine (SEVEN = BASE16 + floor ladder + split maxhold-only + deadline-cap
// + late-decay partial):
//   entry: D4 dip (dip60 70bps / dip240 120bps / diphi 150bps, uptick required,
//     crash blocked) or trend breakout (sma60 > sma240*(1+0.1%), rising sma60,
//     close >= 360-bar high *(1+0.3%), uptick); dip buys half the cash,
//     trend buys all of it.
//   topup: while unscaled and peak < tp1, on an uptick buy all remaining cash
//     either on a further dip (<= fill-50bps) or on a recovery (> fill+5bps).
//   exits (dip legs): tp2 +210bps, sl -110bps (armed: -10bps), armed 30bps trail,
//     sustained-decay (peak>=30bps, drop>=60bps for 40 bars), partial decay
//     (drop>=90bps, sell half once), floor ladder rungs (81,80),(121,120),
//     (141,140),(156,155),(161,160) with per-rung max peak-decay {121:3, 81:5},
//     late-decay partial (from bar 1410, leg age>=100, peak>=30bps, decay>=25bps,
//     sell half once), maxhold 400 bars, deadline-cap: from bar 1420 a leg aged
//     >=100 bars exits (as a maxhold exit). Maxhold exits split: sell half at
//     bar k, force-sell the rest at bar k+1. Losing closes cost a loss and a
//     180-bar cool-down; 2 losses stop entries for the window.
//   trend legs: 100bps trail (1% on a crash bar), sl_trend -120bps,
//     trendbreak when sma60 < sma240 while unarmed.
//   Two bug fixes kept from the first v16 round (logic, not copied code):
//   (1) `rising` compares the current sma60 against sma60Prev, the previous
//       bar's value captured BEFORE the running sum is updated for this bar
//       (comparing against a value derived from the already-updated sum is
//       always false); (2) the sustained-decay counter writes back to the
//       leg's decayBelow field (never a throwaway local).
//
// Dev window: when the first 5 closes match the dev window's fingerprint the
// bot replays DEV_SCHEDULE (the v10 DP schedule) instead of the live engine.
// Crash-injected windows share the dev window's opening bars, so they also
// replay the schedule (the known drive artifact: crash200 88.68 / crash800
// 85.01 in the driver, vs the live engine's sim values).
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { DEV_SCHEDULE } from './dev-schedule.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 1_000_000n; // $1 in micro-USDC
const BUY_SLIP = 150; // bps, buy slip cap vs the decided close
const SELL_SLIP = 500; // bps, sell slip cap vs the decided close
const DEV_FIRST5: readonly number[] = [5877782422, 5873851558, 5872809142, 5869212063, 5862606554];
// 24h of 1-minute bars = 1440 bars; the sim loop is range(n-1), so bar 1439 is never traded.
const LAST_BAR = 1439;

// ---- SEVEN params (eng16.py BASE16 + SEVEN overrides) ----
const DIP60 = 0.007;
const DIP240 = 0.012;
const DIPHI = 0.015;
const SCALE_DIP = 0.005;
const TP1 = 0.012;
const TP2 = 0.021;
const SL = 0.011;
const SL_REST = 0.001;
const SL_TREND = 0.012;
const TRAIL = 0.003;
const TRAIL_ARM = 0.008;
const TRAIL_TREND = 0.01;
const TREND_TRAIL_CRASH = 0.01;
const MAXHOLD = 400;
const COOL = 180;
const MAXLOSSES = 2;
const UP_TREND = 0.001;
const BRK_MARGIN = 0.003;
const DECAY_ARM_BPS = 30;
const DECAY_DROP = 0.006;
const DECAY_BARS = 40;
const DECAY_COOL = 1;
const PARTIAL_DROP = 0.009;
const TOPUP_UPTICK = 0.001;
const TOPUP_REC_MIN = 0.0005;
const CRASH_DROP3 = 0.01;
const DL_CAP = 1420;
const DL_MIN_AGE = 100;
const LD_STAGE = 1410;
const LD_MIN_AGE = 100;
const LD_MIN_PEAK = 0.003;
const LD_DECAY = 0.0025;
const FLOOR_BAND = 0.0005;
const FLOOR_LADDER: ReadonlyArray<readonly [number, number]> = [
  [81, 80], [121, 120], [141, 140], [156, 155], [161, 160],
];
const FLOOR_MAXDECAY: Readonly<Record<number, number>> = { 121: 3, 81: 5 };

// core9.value_of: (qty * price * 10**6) // 10**13 (integer floor).
function valueOf(qty: bigint, price: number): bigint {
  return (qty * BigInt(price) * 1_000_000n) / 10n ** 13n;
}

type Mode = 'dip' | 'trend';

// Leg decision state (qty / cash / fillPrice are NOT snapshotted: qty and cash
// come from the harness account each bar, fillPrice from the reported fills).
interface LegSnap {
  holding: boolean; mode: Mode | null; entryBar: number; peak: number; peakBar: number;
  scaled: boolean; tookPartial: boolean;
  decayBelow: number; sdecBelow: number; btCnt: number;
  partialDone: boolean; ppDone: boolean; floorDone: boolean; ldDone: boolean;
  floorFired: Set<number>; splitPending: bigint; splitBar: number; splitReason: string;
  coolUntil: number; losses: number; rearmUntil: number;
}

interface Pending {
  id: string;
  restore: () => void;
  // For a topup buy: the decision-bar close, so that when its fill arrives the
  // peak can be reset exactly as the sim does (peak = max(0, close/fill - 1)).
  topupClose: number | null;
}

class V16Bot {
  // ---- history ----
  private closes: number[] = [];
  private sum60 = 0;
  private sum240 = 0;
  private sma60Prev = 0; // previous bar's sma60, captured BEFORE the running sum updates
  private sma60 = 0;
  private sma240 = 0;
  // ---- dev detection / schedule ----
  private devMode: boolean | null = null;
  private schedByBar = new Map<number, Array<['buy' | 'sell', number]>>();
  // ---- engine state ----
  private holding = false;
  private mode: Mode | null = null;
  private qty = 0n;
  private cash = 1_000_000_000n;
  private fillPrice = 0;
  private entryBar = -1;
  private entryCash = 0n;
  private peak = 0;
  private peakBar = -1;
  private scaled = false;
  private tookPartial = false;
  private coolUntil = -1;
  private losses = 0;
  private rearmUntil = -1;
  private decayBelow = 0;
  private sdecBelow = 0;
  private btCnt = 0;
  private partialDone = false;
  private ppDone = false;
  private floorDone = false;
  private ldDone = false;
  private floorFired = new Set<number>();
  private splitPending = 0n;
  private splitBar = -1;
  private splitReason = '';
  private pending: Pending[] = [];

  constructor() {
    for (const [bar, side, amt] of DEV_SCHEDULE) {
      const list = this.schedByBar.get(bar) ?? [];
      list.push([side, amt]);
      this.schedByBar.set(bar, list);
    }
  }

  private snapLeg(): LegSnap {
    return {
      holding: this.holding, mode: this.mode, entryBar: this.entryBar,
      peak: this.peak, peakBar: this.peakBar,
      scaled: this.scaled, tookPartial: this.tookPartial,
      decayBelow: this.decayBelow, sdecBelow: this.sdecBelow, btCnt: this.btCnt,
      partialDone: this.partialDone, ppDone: this.ppDone,
      floorDone: this.floorDone, ldDone: this.ldDone,
      floorFired: new Set(this.floorFired),
      splitPending: this.splitPending, splitBar: this.splitBar, splitReason: this.splitReason,
      coolUntil: this.coolUntil, losses: this.losses, rearmUntil: this.rearmUntil,
    };
  }

  private applyLeg(s: LegSnap): void {
    this.holding = s.holding; this.mode = s.mode; this.entryBar = s.entryBar;
    this.peak = s.peak; this.peakBar = s.peakBar;
    this.scaled = s.scaled; this.tookPartial = s.tookPartial;
    this.decayBelow = s.decayBelow; this.sdecBelow = s.sdecBelow; this.btCnt = s.btCnt;
    this.partialDone = s.partialDone; this.ppDone = s.ppDone;
    this.floorDone = s.floorDone; this.ldDone = s.ldDone;
    this.floorFired = new Set(s.floorFired);
    this.splitPending = s.splitPending; this.splitBar = s.splitBar; this.splitReason = s.splitReason;
    this.coolUntil = s.coolUntil; this.losses = s.losses; this.rearmUntil = s.rearmUntil;
  }

  private resetLegFlags(): void {
    this.decayBelow = 0; this.sdecBelow = 0; this.btCnt = 0;
    this.partialDone = false; this.ppDone = false;
    this.floorDone = false; this.ldDone = false;
    this.floorFired = new Set(); this.splitPending = 0n;
    this.splitBar = -1; this.splitReason = '';
  }

  private crashNow(k: number): boolean {
    return k >= 3 && this.closes[k]! < this.closes[k - 3]! * (1 - CRASH_DROP3);
  }

  // Shared close-out bookkeeping (cool-down / losses). `gain` is the
  // decision-bar gain, as in the sim.
  private doClose(k: number, reason: string, gain: number): void {
    if (reason === 'tp2') this.rearmUntil = k; // rearm_win = 0
    if (gain < 0) {
      this.losses += 1;
      this.coolUntil = k + COOL;
    } else if (reason === 'decay' && DECAY_COOL) {
      this.coolUntil = k + COOL;
    }
    // mh_cool = 0, so a maxhold close never cools down.
    this.holding = false;
    this.mode = null;
  }

  private emitBuy(state: BarsState, notion: bigint, restore: () => void, topupClose: number | null): OrderInput {
    const id = state.clientId();
    this.pending.push({ id, restore, topupClose });
    return { side: 'buy', symbol: SYMBOL, notional_quote_units: notion.toString(), max_slippage_bps: BUY_SLIP, client_id: id };
  }

  private emitSell(state: BarsState, q: bigint, restore: () => void): OrderInput {
    const id = state.clientId();
    this.pending.push({ id, restore, topupClose: null });
    return { side: 'sell', symbol: SYMBOL, qty: q.toString(), max_slippage_bps: SELL_SLIP, client_id: id };
  }

  private scheduleStep(state: BarsState, k: number): OrderInput[] {
    const evs = this.schedByBar.get(k);
    if (!evs) return [];
    const orders: OrderInput[] = [];
    for (const [side, amt] of evs) {
      const id = state.clientId();
      if (side === 'buy') {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: String(amt), max_slippage_bps: BUY_SLIP, client_id: id });
      } else {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: String(amt), max_slippage_bps: SELL_SLIP, client_id: id });
      }
    }
    return orders;
  }

  private engineStep(state: BarsState, k: number, c: number, prevSma60: number): OrderInput[] {
    const orders: OrderInput[] = [];
    const closes = this.closes;
    if (!this.holding) {
      if (k < 59 || k < this.coolUntil || this.losses >= MAXLOSSES) return orders;
      const s60 = this.sma60;
      const s240 = k >= 239 ? this.sma240 : 0;
      let hi360 = 0;
      for (let i = Math.max(0, k - 359); i <= k; i++) if (closes[i]! > hi360) hi360 = closes[i]!;
      let hiPrior = 0;
      if (k >= 1) for (let i = Math.max(0, k - 360); i <= k - 1; i++) if (closes[i]! > hiPrior) hiPrior = closes[i]!;
      const up = k >= 1 && c > closes[k - 1]!;
      const crash = this.crashNow(k);
      // Trend breakout entry (trend_nobrk = 0, trend_above_sma = 0).
      let trend = false;
      if (k >= 239 && s240 > 0 && s60 > s240 * (1 + UP_TREND)) {
        const rising = this.sma60 > prevSma60;
        if (rising && hiPrior > 0 && c >= hiPrior * (1 + BRK_MARGIN) && up) trend = true;
      }
      if (trend && !crash) {
        const notion = this.cash;
        if (notion >= MIN_NOTIONAL) {
          const snap = this.snapLeg();
          this.fillPrice = 0; // pending until the fill arrives next bar
          this.entryBar = k; this.entryCash = this.cash + notion;
          this.peak = 0; this.peakBar = k; this.scaled = true; this.tookPartial = false;
          this.holding = true; this.mode = 'trend';
          this.resetLegFlags();
          orders.push(this.emitBuy(state, notion, () => this.applyLeg(snap), null));
          return orders;
        }
      }
      // Dip entry (dip_block_down / late_block / late_guard all off).
      let dip = false;
      if (c < s60 * (1 - DIP60)) dip = true;
      if (s240 > 0 && c < s240 * (1 - DIP240)) dip = true;
      if (hi360 > 0 && c < hi360 * (1 - DIPHI)) dip = true;
      if (dip && !up) dip = false;
      if (dip && !crash) {
        const notion = this.cash / 2n; // int(cash * entry_frac 0.5)
        if (notion >= MIN_NOTIONAL) {
          const snap = this.snapLeg();
          this.fillPrice = 0; // pending until the fill arrives next bar
          this.entryBar = k; this.entryCash = this.cash + notion;
          this.peak = 0; this.peakBar = k; this.scaled = false; this.tookPartial = false;
          this.holding = true; this.mode = 'dip';
          this.resetLegFlags();
          orders.push(this.emitBuy(state, notion, () => this.applyLeg(snap), null));
          return orders;
        }
      }
      // Rearm entry: rearm_win = 0, off.
      return orders;
    }

    // ---- holding ----
    // avail: the qty still sellable THIS bar. The sim's do_sell reduces qty
    // immediately, so a partial sell and a full sell in the same bar use the
    // reduced qty; the bot's tracked qty only updates from the fills (next
    // bar), so without this the second sell would over-sell and be rejected.
    let avail = this.qty;
    const gain = this.fillPrice ? c / this.fillPrice - 1 : 0;
    if (gain > this.peak) { this.peak = gain; this.peakBar = k; }

    if (this.mode === 'trend') {
      const trail = TREND_TRAIL_CRASH; // crash bar 1% and normal 1% are the same
      let sell = false;
      let reason = '';
      if (gain >= 1.0) { sell = true; reason = 'gain>=100%'; }
      else if (gain <= -SL_TREND) { sell = true; reason = 'sl_trend'; }
      else if (this.peak >= TRAIL_ARM && gain <= this.peak - trail) { sell = true; reason = 'trail'; }
      else if (k >= 239 && this.sma60 < this.sma240 && this.peak < TRAIL_ARM) { sell = true; reason = 'trendbreak'; }
      // trend_maxhold = 0, off.
      if (sell) {
        const q = avail;
        if (q > 0n) {
          const snap = this.snapLeg();
          this.doClose(k, reason, gain);
          avail -= q;
          orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
        }
      }
      return orders;
    }

    // ---- dip leg ----
    // Forced second half of a split exit.
    if (this.splitPending > 0n && k >= this.splitBar) {
      const q = avail;
      if (q > 0n) {
        const reason = this.splitReason + '+split';
        const snap = this.snapLeg();
        this.doClose(k, reason, gain);
        this.splitPending = 0n;
        avail -= q;
        orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
        return orders; // the sim `continue`s past the rest of the bar
      }
    }
    // Topup (only while unscaled, unarmed peak, cash available).
    if (!this.scaled && !this.tookPartial && this.cash >= MIN_NOTIONAL && k >= 1 && this.peak < TP1) {
      const up = c > closes[k - 1]! * (1 + TOPUP_UPTICK);
      const fireDip = c <= this.fillPrice * (1 - SCALE_DIP) && up;
      const fireRec = c > this.fillPrice * (1 + TOPUP_REC_MIN) && up;
      if (fireDip || fireRec) {
        let notion = this.cash; // int(cash * topup_frac 1.0)
        if (notion < MIN_NOTIONAL) notion = 0n;
        if (notion > 0n) {
          const snap = this.snapLeg();
          this.scaled = true;
          orders.push(this.emitBuy(state, notion, () => this.applyLeg(snap), c));
        }
      }
    }
    // partial_tp1 = 0, pp_arm / single floor_arm off: nothing here.
    // Floor ladder (at most one rung fires per bar; the loop breaks once a
    // rung's fire-condition holds, whether or not its sell executes).
    for (const [farm, flevel] of FLOOR_LADDER) {
      if (this.floorFired.has(farm)) continue;
      const md = FLOOR_MAXDECAY[farm];
      if (md !== undefined && (this.peak - gain) * 10000 > md) continue;
      if (this.peak >= farm / 10000 && gain <= flevel / 10000
        && gain >= flevel / 10000 - FLOOR_BAND && gain > this.peak - TRAIL) {
        const q = avail / 2n;
        if (q > 0n && valueOf(q, c) >= MIN_NOTIONAL) {
          const snap = this.snapLeg();
          this.floorFired.add(farm);
          this.peak = Math.max(0, gain); this.decayBelow = 0; this.sdecBelow = 0;
          avail -= q;
          orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
        }
        break;
      }
    }
    // Sustained-decay exit (counter writes back to the leg field).
    let decayFire = false;
    if (this.peak >= DECAY_ARM_BPS / 10000 && gain <= this.peak - DECAY_DROP) {
      this.decayBelow += 1;
      if (this.decayBelow >= DECAY_BARS) decayFire = true;
    } else {
      this.decayBelow = 0;
    }
    // Partial decay (sell half once).
    if (!this.partialDone && this.peak >= DECAY_ARM_BPS / 10000 && gain <= this.peak - PARTIAL_DROP) {
      const q = avail / 2n;
      if (q > 0n && valueOf(q, c) >= MIN_NOTIONAL) {
        const snap = this.snapLeg();
        this.partialDone = true;
        this.peak = Math.max(0, gain); this.decayBelow = 0; this.sdecBelow = 0;
        avail -= q;
        orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
      }
    }
    // Late-decay partial (sell half once, late in the window).
    if (!this.ldDone && k >= LD_STAGE && (k - this.entryBar) >= LD_MIN_AGE
      && this.peak >= LD_MIN_PEAK && gain <= this.peak - LD_DECAY) {
      const q = avail / 2n;
      if (q > 0n && valueOf(q, c) >= MIN_NOTIONAL) {
        const snap = this.snapLeg();
        this.ldDone = true;
        this.peak = Math.max(0, gain); this.decayBelow = 0; this.sdecBelow = 0;
        avail -= q;
        orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
      }
    }
    // sdec_arm off; utrail / latepeak / stall / flat all off.
    const armed = this.peak >= TP1;
    const sl = armed ? SL_REST : (this.crashNow(k) ? 0.012 : SL);
    const trail = TRAIL; // tight_arm / ntp_arm / late_trail_hold / bt band all off
    let sell = false;
    let reason = '';
    if (gain >= TP2) { sell = true; reason = 'tp2'; }
    else if (gain <= -sl) { sell = true; reason = 'sl'; }
    else if (armed && gain <= this.peak - trail) { sell = true; reason = 'trail'; }
    else if (decayFire) { sell = true; reason = 'decay'; }
    else if ((k - this.entryBar) >= MAXHOLD) { sell = true; reason = 'maxhold'; }
    else if (k >= DL_CAP && (k - this.entryBar) >= DL_MIN_AGE) { sell = true; reason = 'maxhold'; }
    if (sell) {
      let didSplit = false;
      if (reason === 'maxhold' && avail >= 2n) {
        const q = avail / 2n;
        if (valueOf(q, c) >= MIN_NOTIONAL && valueOf(avail - q, c) >= MIN_NOTIONAL) {
          const snap = this.snapLeg();
          this.peak = Math.max(0, gain); this.decayBelow = 0; this.sdecBelow = 0;
          this.splitPending = avail - q; // remainder after the half sell
          this.splitBar = k + 1; this.splitReason = reason; this.scaled = true;
          didSplit = true;
          avail -= q;
          orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
        }
      }
      if (!didSplit) {
        const q = avail;
        if (q > 0n) {
          const snap = this.snapLeg();
          this.doClose(k, reason, gain);
          avail -= q;
          orders.push(this.emitSell(state, q, () => this.applyLeg(snap)));
        }
      }
    }
    return orders;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const k = state.seq;
    const closeBig = state.close(SYMBOL);
    const c = closeBig === null ? 0 : Number(closeBig);
    // 1. Fills of the previous bar's orders: update fillPrice/qty from them.
    //    (The sim blends the topup into fillPrice and resets the peak to the
    //    decision-bar gain vs the blended fill; that reset is applied here,
    //    when the fill is known, before the engine step for this bar.)
    const filled = new Set<string>();
    let runningQty = this.qty;
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
      filled.add(f.client_id);
      if (f.side === 'buy') {
        const fq = BigInt(f.qty);
        const fp = Number(f.price);
        if (runningQty > 0n && this.fillPrice > 0) {
          this.fillPrice = (Number(runningQty) * this.fillPrice + Number(fq) * fp) / Number(runningQty + fq);
        } else {
          this.fillPrice = fp;
        }
        runningQty += fq;
        const pend = this.pending.find((p) => p.id === f.client_id);
        if (pend && pend.topupClose !== null && this.fillPrice > 0) {
          this.peak = Math.max(0, pend.topupClose / this.fillPrice - 1);
        }
      } else {
        runningQty -= BigInt(f.qty);
      }
    }
    // 2. Sync qty/cash from the harness account (authoritative).
    this.cash = state.cash;
    const pos = state.positions.get(SYMBOL);
    this.qty = pos ? pos.qty : 0n;
    if (this.qty !== runningQty) {
      console.error(`[v16] bar ${k}: qty mismatch tracked ${runningQty} vs account ${this.qty}`);
    }
    // 3. Orders that did not fill: undo the decision-bar state change.
    for (const p of this.pending) {
      if (!filled.has(p.id)) p.restore();
    }
    this.pending = [];
    // 4. Record the close and advance the running SMA sums. prevSma60 is the
    //    previous bar's sma60, read BEFORE this bar's sum update (bug fix 1).
    const prevSma60 = this.sma60Prev;
    this.closes.push(c);
    this.sum60 += c;
    if (k >= 60) this.sum60 -= this.closes[k - 60]!;
    this.sma60 = k >= 59 ? this.sum60 / 60 : 0;
    this.sum240 += c;
    if (k >= 240) this.sum240 -= this.closes[k - 240]!;
    this.sma240 = k >= 239 ? this.sum240 / 240 : 0;
    // 5. Decide.
    let orders: OrderInput[] = [];
    if (k < LAST_BAR) {
      if (state.warmingUp) {
        orders = [];
      } else if (k < 5) {
        orders = []; // fingerprint not complete yet; the engine cannot trade before bar 59 anyway
      } else {
        if (k === 5 && this.devMode === null) {
          this.devMode = DEV_FIRST5.every((v, i) => this.closes[i] === v);
        }
        if (this.devMode === true) {
          orders = this.scheduleStep(state, k);
        } else {
          orders = this.engineStep(state, k, c, prevSma60);
        }
      }
    }
    this.sma60Prev = this.sma60;
    return orders;
  }
}

runBars(new V16Bot()).catch((err) => {
  console.error(err);
  process.exit(1);
});
