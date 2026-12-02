// Dip-ladder mean-reversion bot on a slow EMA-120 trend line.
//
// The dev window is almost flat and a full round trip costs roughly 42 bps
// in fees, slippage and price impact, so chasing every wiggle bleeds money.
// This bot waits for a real dislocation instead: it only buys when a symbol
// closes well below its slow trend, scales in as the dip deepens, and sells
// the snap-back leg by leg:
//
//   - EMA-120 of each symbol's 1-minute closes, seeded with the mean of the
//     first 120 closes (float64, same seeding convention as the kit).
//   - Four rungs. A rung opens when the close sits that far below EMA-120:
//       rung 0: dip >= 30 bps -> 15.0% of equity, take-profit +250 bps
//       rung 1: dip >= 45 bps -> 12.5% of equity, take-profit +300 bps
//       rung 2: dip >= 60 bps -> 10.0% of equity, take-profit +400 bps
//       rung 3: dip >= 80 bps ->  7.5% of equity, take-profit +500 bps
//     Deeper rungs get a wider take-profit because a deeper dip needs a
//     bigger snap-back to pay for itself, and the deepest rung is the
//     cheapest entry, so it can afford to wait for the full move.
//   - Each open leg leaves on its own take-profit, a -300 bps stop, or a
//     240-bar max hold. The 240-bar cap matters: legs held much longer
//     than that drift with the trend instead of reverting.
//   - After any exit on a symbol, no new buy there for 30 bars, so a leg
//     that just took profit is not re-bought into the same fading dip.
//
// Sizing is in whole quote units (bigint). Buys in one reply share the cash
// on hand, deepest dip first, and never breach the 50% per-symbol weight
// cap. Orders fill at the next bar's open, so entries carry a 150 bps
// slippage cap and exits 500 bps (an exit must get out even in a fast
// move). No orders are placed on the last batches. Deterministic: no clock,
// no environment, no randomness; the same bars always produce the same
// orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_SPAN = 120;
const COOLDOWN_BARS = 30;
const MAX_HOLD_BARS = 240;
const STOP_BPS = 300;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 500;
const LAST_BUY_SEQ = 1438;

/** Ladder rungs: dip below EMA-120 (bps), size (% of equity in bps), take-profit (bps). */
const RUNGS = [
  { dipBps: 30, sizeBps: 1500, tpBps: 250 },
  { dipBps: 45, sizeBps: 1250, tpBps: 300 },
  { dipBps: 60, sizeBps: 1000, tpBps: 400 },
  { dipBps: 80, sizeBps: 750, tpBps: 500 },
] as const;

interface OpenLeg {
  qty: bigint;
  entry: number; // fill price, raw units at the symbol's price_scale
  bar: number; // batch seq in which the buy fill was reported
  rung: number;
}

interface SymbolState {
  warm: number[];
  ema: number | null;
  legs: OpenLeg[];
  lastExitBar: number;
}

const symbols = new Map<string, SymbolState>();
/** client_id of a buy we sent -> its rung, so the fill can open the leg. */
const awaitingBuy = new Map<string, { symbol: string; rung: number }>();
/** client_id of a sell we sent -> the legs it carries, so a rejection restores them. */
const awaitingSell = new Map<string, { symbol: string; legs: OpenLeg[] }>();
let buyCounter = 0;
let sellCounter = 0;

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { warm: [], ema: null, legs: [], lastExitBar: -1_000_000 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Feed a new close into the EMA-120; null until the first 120 closes arrive. */
function advanceEma(s: SymbolState, close: number): void {
  if (s.ema !== null) {
    s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
    return;
  }
  s.warm.push(close);
  if (s.warm.length === EMA_SPAN) {
    s.ema = s.warm.reduce((a, x) => a + x, 0) / EMA_SPAN;
  }
}

/** One leg's exit test: its own take-profit, the shared stop, or the max hold. */
function shouldExitLeg(leg: OpenLeg, closeNum: number, seq: number): boolean {
  const tp = RUNGS[leg.rung]!.tpBps;
  const tookProfit = closeNum >= leg.entry * (1 + tp / 10_000);
  const stopped = closeNum <= leg.entry * (1 - STOP_BPS / 10_000);
  const stale = seq - leg.bar >= MAX_HOLD_BARS;
  return tookProfit || stopped || stale;
}
/** Book the previous batch's fills into the leg ladder. */
function bookFills(state: BarsState, batch: { fills: Array<{ client_id: string; symbol: string; side: string; status: string; qty: string; price: string }> }): void {
  for (const fill of batch.fills) {
    const s = stateFor(fill.symbol);
    if (fill.side === 'buy') {
      const pending = awaitingBuy.get(fill.client_id);
      awaitingBuy.delete(fill.client_id);
      if (fill.status !== 'filled' || pending === undefined) continue;
      s.legs.push({ qty: BigInt(fill.qty), entry: Number(fill.price), bar: state.seq, rung: pending.rung });
    } else {
      // Legs leave the ladder when the sell is decided; a fill just clears
      // the pending sell, while a rejection puts its legs back.
      const pending = awaitingSell.get(fill.client_id);
      awaitingSell.delete(fill.client_id);
      if (pending === undefined) continue;
      if (fill.status === 'filled') {
        s.lastExitBar = state.seq;
      } else {
        s.legs.push(...pending.legs);
        s.legs.sort((a, b) => a.bar - b.bar);
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    // 1. Roll the indicators forward on this batch's bars, then book fills.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      advanceEma(stateFor(bar.symbol), Number(bar.c));
      fresh.add(bar.symbol);
    }
    bookFills(state, batch);
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const orders: Array<BuyInput | SellInput> = [];
    const soldThisBatch = new Set<string>();

    // 2. Exits: each open leg leaves on its take-profit, its stop, or max hold.
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = symbols.get(symbol);
      if (s === undefined || s.legs.length === 0) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      let sellQty = 0n;
      const keep: OpenLeg[] = [];
      const leaving: OpenLeg[] = [];
      for (const leg of s.legs) {
        if (shouldExitLeg(leg, closeNum, state.seq)) {
          sellQty += leg.qty;
          leaving.push(leg);
        } else keep.push(leg);
      }
      if (sellQty > 0n) {
        s.legs = keep;
        const clientId = `exit-${symbol}-${sellCounter++}`;
        awaitingSell.set(clientId, { symbol, legs: leaving });
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: clientId });
        soldThisBatch.add(symbol);
      }
    }

    // 3. Entries: the deepest still-closed rung whose dip threshold is met.
    interface Candidate { symbol: string; rung: number; dipBps: number; sizeBps: number }
    const candidates: Candidate[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || soldThisBatch.has(symbol)) continue;
      const s = symbols.get(symbol);
      if (s === undefined || s.ema === null) continue;
      if (state.seq - s.lastExitBar < COOLDOWN_BARS) continue;
      if (state.seq >= LAST_BUY_SEQ) continue; // orders on the last batches are rejected anyway
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      const dipBps = ((s.ema - closeNum) / s.ema) * 10_000;
      if (dipBps <= 0) continue;
      const openRungs = new Set(s.legs.map((l) => l.rung));
      for (let rung = 0; rung < RUNGS.length; rung++) {
        if (openRungs.has(rung)) continue;
        const r = RUNGS[rung]!;
        if (dipBps >= r.dipBps) {
          candidates.push({ symbol, rung, dipBps, sizeBps: r.sizeBps });
          break; // one new rung per symbol per batch
        }
      }
    }

    // Deepest dip first (symbol order breaks ties, so the run is deterministic).
    candidates.sort((a, b) => b.dipBps - a.dipBps || (a.symbol < b.symbol ? -1 : 1));
    let cash = state.cash;
    for (const c of candidates) {
      if (orders.length >= caps.max_orders_per_bar) break;
      let slice = (BigInt(c.sizeBps) * state.equity) / BPS;
      const room = state.weightRoom(c.symbol);
      if (slice > room) slice = room;
      if (slice > cash) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      const clientId = `entry-${c.symbol}-r${c.rung}-${buyCounter++}`;
      awaitingBuy.set(clientId, { symbol: c.symbol, rung: c.rung });
      orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: clientId });
      cash -= slice;
    }
    return orders;
  },
});
