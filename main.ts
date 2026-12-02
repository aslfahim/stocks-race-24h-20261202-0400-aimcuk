// MACD Histogram + ADX Trend Rider — tokenized-stocks trading bot.
//
// Strategy (long only, NVDAX / TSLAX / QQQX / SPYX on 1-minute bars):
//   Core leg rider. Enter when the MACD histogram is positive, rising and at
//   least 3 bps of the price, while ADX(14) is >= 32, +DI is above -DI and the
//   close sits above EMA(120) (the long-term regime filter). The entry buys
//   35% of equity. While the leg extends (histogram still rising, ADX still
//   strong) scale in +10% of equity per tranche, at least 30 bars apart, up to
//   the 50% position cap. A core lot exits on a 110 bps trailing stop from its
//   peak close, a -200 bps hard stop against its cost, or banks half at
//   +400 bps. After a full core exit the symbol rests 10 bars.
//   Histogram-trough probes. While the trend is up (ADX >= 25, +DI > -DI,
//   close above EMA(120)) a histogram trough near zero — the histogram turns
//   back up from between -3 and +6 bps — is a small 5%-of-equity probe. Out
//   at +150 bps, or -60 bps. Probes are the trade volume between the rare big
//   legs; each one is small enough that a loss costs little, and the winners
//   pay for the round trip.
//   QQQX / SPYX are traded by the same rules; their moves are thin, so they
//   mostly contribute probes and small legs while NVDAX / TSLAX do the work.
//   No entries in the first 60 bars: the indicators are still seeding then
//   (see WARMUP_BARS).
//
// All arithmetic is float64 on prices in raw units (ratios, so the price
// scale cancels) plus bigint quote units for money. No wall clock, no
// environment reads, no randomness: two runs on the same bars give the same
// orders. Fills are reconciled from each batch's fills via client_id, so the
// lot book always matches the harness.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- tuned parameters (offline sim on the dev window; mid-plateau picks) ----
const MACD_FAST = 12;
const MACD_SLOW = 26;
const MACD_SIGNAL = 9;
const ADX_SPAN = 14;
const ADX_CORE_MIN = 32;
const ADX_PROBE_MIN = 25;
const HIST_MIN_BPS = 3;
const REGIME_EMA = 120;
const CORE_ENTRY_BPS = 3500; // 35% of equity
const SCALE_BPS = 1000; // +10% of equity per scale-in tranche
const SCALE_MIN_BARS = 30;
const PROBE_BPS = 500; // 5% of equity
const TRAIL_BPS = 110;
const HARD_STOP_BPS = 200;
const CORE_TP_BPS = 400; // bank half the lot
const PROBE_TP_BPS = 150;
const PROBE_STOP_BPS = 60;
const PROBE_TROUGH_MIN_BPS = -3;
const PROBE_TROUGH_MAX_BPS = 6;
const COOLDOWN_BARS = 10;
const MAX_SLIPPAGE_BPS = 1000;
/**
 * No entries before this batch: MACD(26), the signal EMA and ADX(14) are all
 * seeded from the first bars, and EMA(120) has barely started, so signals
 * from the first hour are noise — on the dev window the only trade they
 * produced lost $6.36. The plateau is wide (40–120 bars all grade the same),
 * so 60 is a mid-plateau pick, not a tuned edge. Exits are never gated.
 */
const WARMUP_BARS = 60;

type LotKind = 'core' | 'probe';

interface Lot {
  id: number;
  kind: LotKind;
  qty: bigint;
  cost: bigint;
  peak: number;
  tpDone: boolean;
  entrySeq: number;
}

interface Pending {
  kind: 'buy-core' | 'buy-scale' | 'buy-probe' | 'sell';
  sym: string;
  lotId: number; // lot the order belongs to (sell) or -1 (buy)
}

/** Per-symbol indicator state, updated bar by bar. */
interface Series {
  emaFast: number | null;
  emaSlow: number | null;
  emaSignal: number | null;
  emaRegime: number | null;
  /** Last three raw MACD histogram values, newest last. */
  hists: number[];
  /** ADX state (Wilder). */
  prevH: number | null;
  prevL: number | null;
  prevC: number | null;
  moves: number;
  plus: number;
  minus: number;
  range: number;
  dxSum: number;
  dxBars: number;
  adx: number | null;
  plusDi: number | null;
  minusDi: number | null;
}

const series = new Map<string, Series>();
const lots = new Map<string, Lot[]>();
const pending = new Map<string, Pending>();
const coreCoolUntil = new Map<string, number>();
const probeCoolUntil = new Map<string, number>();
const lastScaleSeq = new Map<string, number>();
let nextLotId = 1;
let nextOrderNo = 1;

function newSeries(): Series {
  return {
    emaFast: null, emaSlow: null, emaSignal: null, emaRegime: null,
    hists: [], prevH: null, prevL: null, prevC: null,
    moves: 0, plus: 0, minus: 0, range: 0,
    dxSum: 0, dxBars: 0, adx: null, plusDi: null, minusDi: null,
  };
}

function emaStep(prev: number | null, value: number, span: number): number {
  if (prev === null) return value;
  const k = 2 / (span + 1);
  return value * k + prev * (1 - k);
}

/** Fold one bar into its symbol's indicators. */
function push(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = newSeries()));
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  s.emaFast = emaStep(s.emaFast, c, MACD_FAST);
  s.emaSlow = emaStep(s.emaSlow, c, MACD_SLOW);
  const macd = s.emaFast - s.emaSlow;
  s.emaSignal = emaStep(s.emaSignal, macd, MACD_SIGNAL);
  const hist = macd - s.emaSignal;
  s.hists.push(hist);
  if (s.hists.length > 3) s.hists.shift();
  s.emaRegime = emaStep(s.emaRegime, c, REGIME_EMA);
  if (s.prevH !== null && s.prevL !== null && s.prevC !== null) {
    const up = h - s.prevH;
    const down = s.prevL - l;
    const plusDm = up > 0 && up > down ? up : 0;
    const minusDm = down > 0 && down > up ? down : 0;
    let tr = h - l;
    const d1 = h - s.prevC < 0 ? s.prevC - h : h - s.prevC;
    if (d1 > tr) tr = d1;
    const d2 = l - s.prevC < 0 ? s.prevC - l : l - s.prevC;
    if (d2 > tr) tr = d2;
    s.moves++;
    if (s.moves < ADX_SPAN) {
      s.plus += plusDm;
      s.minus += minusDm;
      s.range += tr;
    } else {
      s.plus = s.plus - s.plus / ADX_SPAN + plusDm;
      s.minus = s.minus - s.minus / ADX_SPAN + minusDm;
      s.range = s.range - s.range / ADX_SPAN + tr;
    }
    if (s.moves >= ADX_SPAN) {
      if (s.range === 0) {
        s.plusDi = 0;
        s.minusDi = 0;
      } else {
        s.plusDi = (100 * s.plus) / s.range;
        s.minusDi = (100 * s.minus) / s.range;
      }
      const diSum = s.plusDi + s.minusDi;
      const dx = diSum === 0 ? null : (100 * Math.abs(s.plusDi - s.minusDi)) / diSum;
      if (s.adx === null) {
        if (dx !== null) s.dxSum += dx;
        if (++s.dxBars === ADX_SPAN) s.adx = s.dxSum / ADX_SPAN;
      } else if (dx !== null) {
        s.adx = (s.adx * (ADX_SPAN - 1) + dx) / ADX_SPAN;
      }
    }
  }
  s.prevH = h;
  s.prevL = l;
  s.prevC = c;
}

/** Reconcile the previous batch's fills into the lot book. */
function reconcile(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    const symLots = lots.get(p.sym) ?? [];
    if (fill.side === 'buy') {
      const lot: Lot = {
        id: nextLotId++,
        kind: p.kind === 'buy-core' || p.kind === 'buy-scale' ? 'core' : 'probe',
        qty: BigInt(fill.qty),
        cost: BigInt(fill.notional_quote_units),
        peak: Number(fill.price),
        tpDone: false,
        entrySeq: state.seq,
      };
      symLots.push(lot);
      lots.set(p.sym, symLots);
    } else {
      const lot = symLots.find((x) => x.id === p.lotId);
      if (lot === undefined) continue;
      const sold = BigInt(fill.qty);
      const soldCost = (lot.cost * sold) / lot.qty;
      lot.qty -= sold;
      lot.cost -= soldCost;
      if (lot.qty <= 0n) {
        const idx = symLots.indexOf(lot);
        if (idx >= 0) symLots.splice(idx, 1);
      }
    }
  }
}

function lotsOf(sym: string, kind: LotKind): Lot[] {
  return (lots.get(sym) ?? []).filter((l) => l.kind === kind);
}

function retBps(state: BarsState, sym: string, lot: Lot): number {
  if (lot.cost <= 0n) return 0;
  const value = state.value(sym, lot.qty);
  return (Number(value) - Number(lot.cost)) / Number(lot.cost) * 10000;
}

await runBars({
  onBatch(state, batch) {
    reconcile(state, batch);
    if (state.warmingUp) return [];
    for (const bar of batch.bars) push(bar);

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const cash = state.cash;
    const equity = state.equity;

    for (const { symbol: sym } of state.hello.symbols) {
      const bar = state.latest.get(sym);
      if (bar === undefined) continue; // no bar for this symbol on this batch
      const s = series.get(sym)!;
      if (s.hists.length < 3 || s.emaRegime === null) continue;
      const px = Number(bar.c);
      const hist = s.hists[2]!;
      const histPrev = s.hists[1]!;
      const histPrev2 = s.hists[0]!;
      const histBps = (hist / px) * 10000;
      const histPrevBps = (histPrev / px) * 10000;
      const histPrev2Bps = (histPrev2 / px) * 10000;
      const coreLots = lotsOf(sym, 'core');
      const probeLots = lotsOf(sym, 'probe');
      const trendUp = s.adx !== null && s.plusDi !== null && s.minusDi !== null
        && s.plusDi > s.minusDi && px > s.emaRegime;

      // ---- core exits (per lot) ----
      for (const lot of coreLots) {
        if (px > lot.peak) lot.peak = px;
        const ret = retBps(state, sym, lot);
        const trailHit = ((lot.peak - px) / lot.peak) * 10000 >= TRAIL_BPS;
        const hardHit = ret <= -HARD_STOP_BPS;
        if (trailHit || hardHit) {
          sells.push({ side: 'sell', symbol: sym, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${nextOrderNo++}` });
          pending.set(sells[sells.length - 1]!.client_id!, { kind: 'sell', sym, lotId: lot.id });
          coreCoolUntil.set(sym, state.seq + COOLDOWN_BARS);
        } else if (CORE_TP_BPS > 0 && ret >= CORE_TP_BPS && !lot.tpDone) {
          lot.tpDone = true;
          const half = lot.qty / 2n;
          if (half > 0n) {
            sells.push({ side: 'sell', symbol: sym, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${nextOrderNo++}` });
            pending.set(sells[sells.length - 1]!.client_id!, { kind: 'sell', sym, lotId: lot.id });
          }
        }
      }
      // ---- probe exits (per lot) ----
      for (const lot of probeLots) {
        if (px > lot.peak) lot.peak = px;
        const ret = retBps(state, sym, lot);
        if (ret >= PROBE_TP_BPS || ret <= -PROBE_STOP_BPS) {
          sells.push({ side: 'sell', symbol: sym, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `x${nextOrderNo++}` });
          pending.set(sells[sells.length - 1]!.client_id!, { kind: 'sell', sym, lotId: lot.id });
          probeCoolUntil.set(sym, state.seq + COOLDOWN_BARS);
        }
      }
      // ---- core scale-in ----
      if (state.seq >= WARMUP_BARS && coreLots.length > 0 && s.adx !== null && s.adx >= ADX_CORE_MIN
        && histBps > histPrevBps && histBps >= HIST_MIN_BPS
        && state.seq - (lastScaleSeq.get(sym) ?? -1e9) >= SCALE_MIN_BARS) {
        const room = state.weightRoom(sym);
        let add = (BigInt(SCALE_BPS) * equity) / 10000n;
        if (add > room) add = room;
        if (add > cash) add = cash;
        if (add >= minNotional) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: add.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${nextOrderNo++}` });
          pending.set(buys[buys.length - 1]!.client_id!, { kind: 'buy-scale', sym, lotId: -1 });
          lastScaleSeq.set(sym, state.seq);
        }
      }
      // ---- core entry ----
      if (state.seq >= WARMUP_BARS && coreLots.length === 0 && state.seq >= (coreCoolUntil.get(sym) ?? -1e9)
        && s.adx !== null && s.adx >= ADX_CORE_MIN && trendUp
        && histBps > 0 && histBps > histPrevBps && histBps >= HIST_MIN_BPS) {
        const room = state.weightRoom(sym);
        let size = (BigInt(CORE_ENTRY_BPS) * equity) / 10000n;
        if (size > room) size = room;
        if (size > cash) size = cash;
        if (size >= minNotional) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: size.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `c${nextOrderNo++}` });
          pending.set(buys[buys.length - 1]!.client_id!, { kind: 'buy-core', sym, lotId: -1 });
        }
      }
      // ---- probe entry: histogram trough near zero while the trend is up ----
      if (state.seq >= WARMUP_BARS && probeLots.length === 0 && state.seq >= (probeCoolUntil.get(sym) ?? -1e9)
        && s.adx !== null && s.adx >= ADX_PROBE_MIN && trendUp
        && histBps > histPrevBps && histPrevBps <= histPrev2Bps
        && histPrevBps >= PROBE_TROUGH_MIN_BPS && histPrevBps <= PROBE_TROUGH_MAX_BPS) {
        const room = state.weightRoom(sym);
        let size = (BigInt(PROBE_BPS) * equity) / 10000n;
        if (size > room) size = room;
        if (size > cash) size = cash;
        if (size >= minNotional) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: size.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `p${nextOrderNo++}` });
          pending.set(buys[buys.length - 1]!.client_id!, { kind: 'buy-probe', sym, lotId: -1 });
        }
      }
    }

    // The buys of one reply may together spend at most the cash held when
    // deciding: scale them down proportionally if they exceed it.
    let buyTotal = 0n;
    for (const b of buys) buyTotal += BigInt(b.notional_quote_units);
    if (buyTotal > cash && buyTotal > 0n) {
      const scaled: BuyInput[] = [];
      for (const b of buys) {
        const n = (BigInt(b.notional_quote_units) * cash) / buyTotal;
        if (n >= minNotional) scaled.push({ ...b, notional_quote_units: n.toString() });
        else pending.delete(b.client_id!);
      }
      buys.length = 0;
      buys.push(...scaled);
    }

    // Sells first, then buys; never more than the per-bar order cap.
    const orders: (SellInput | BuyInput)[] = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    // Drop pending records for buys cut by the cap (their orders never go out).
    const kept = new Set(orders.map((o) => o.client_id));
    for (const o of [...sells, ...buys]) if (!kept.has(o.client_id)) pending.delete(o.client_id!);
    return orders;
  },
});
