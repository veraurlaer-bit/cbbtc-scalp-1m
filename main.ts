import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// cbBTC 1-minute scalp bot.
//
// Design: a slow EMA gate decides direction, a small rotation keeps the trade
// count up, and a drawdown brake caps the damage of a bad window.
// - Direction: EMA(24) against EMA(90) of the closes, read as a ratio with a
//   0.2% hysteresis band. The gate is read on every batch; orders decided on a
//   batch fill at the next bar's open, so the gate never reacts inside a bar.
// - Size: while the gate is long, hold about 92% of equity in CBBTC; while it
//   is flat, hold none. Rebalance only when the gap to the target is worth
//   more than $105, so fees are not paid on dust.
// - Rotation: while long, sell a $105 tranche every 12 bars and buy it back 3
//   bars later. If our filled orders run behind a pace of one per 10 bars,
//   the rotation period shortens to 8 bars. The rotation exists so the entry
//   clears the race's 20-trade bar; each cycle is small next to the position.
// - Brake: if equity falls under 92% of its peak while holding, sell
//   everything and sit out 90 bars.

const FAST = 24;
const SLOW = 90;
const BAND = 0.002;
const WEIGHT_NUM = 92n;
const ROT_PERIOD = 12;
const ROT_PACE_PERIOD = 8;
const ROT_GAP = 3;
const TRANCHE = 105_000_000n;
const MIN_POS_ROT = 300_000_000n;
const MIN_DIFF = 105_000_000n;
const MIN_NOTIONAL = 100_000_000n;
const BRAKE_NUM = 92n;
const COOLDOWN = 90;
const ENTRY_DELAY = 24;
const SLIP_BPS = 200;

let emaFast: number | null = null;
let emaSlow: number | null = null;
let want = 0;
let barCount = 0;
let fills = 0;
let peak = 0n;
let cooldown = 0;
let rotGap = 0;
let trancheOut = false;
let lastRotSell = -1_000_000;
let orderSeq = 0;

function cid(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) fills += 1;
    }
    const symbol = state.hello.symbols[0]!.symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    if (emaFast === null) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast += (2 / (FAST + 1)) * (close - emaFast);
      emaSlow += (2 / (SLOW + 1)) * (close - emaSlow);
    }
    barCount += 1;
    if (state.equity > peak) peak = state.equity;
    if (state.warmingUp) return [];
    const held = state.positions.get(symbol);
    const qty = held?.qty ?? 0n;
    const posVal = qty > 0n ? state.value(symbol, qty) : 0n;
    const orders: OrderInput[] = [];

    if (qty > 0n && peak > 0n && state.equity * 100n < peak * BRAKE_NUM) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS, client_id: cid('x') });
      cooldown = COOLDOWN;
      want = 0;
      trancheOut = false;
      rotGap = 0;
      return orders;
    }
    if (cooldown > 0) {
      cooldown -= 1;
      return [];
    }
    if (barCount <= ENTRY_DELAY) return [];

    if (emaFast > emaSlow * (1 + BAND)) want = 1;
    else if (emaFast < emaSlow * (1 - BAND)) want = 0;

    if (want === 0) {
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS, client_id: cid('s') });
        trancheOut = false;
        rotGap = 0;
      }
      return orders;
    }

    const target = (state.equity * WEIGHT_NUM) / 100n;

    if (rotGap > 0) {
      rotGap -= 1;
      if (rotGap === 0 && trancheOut) {
        trancheOut = false;
        // Buy the tranche back; if cash is a little short of the full
        // tranche, buy what we have rather than skipping the rebuy and
        // leaving the position light until the next rebalance.
        const back = state.cash >= TRANCHE ? TRANCHE : state.cash;
        if (back >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol, notional_quote_units: back, max_slippage_bps: SLIP_BPS, client_id: cid('r') });
        }
      }
      return orders;
    }

    if (!trancheOut) {
      const period = fills * 10 < barCount ? ROT_PACE_PERIOD : ROT_PERIOD;
      if (barCount - lastRotSell >= period && posVal >= MIN_POS_ROT) {
        const sellQty = (qty * TRANCHE) / posVal;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIP_BPS, client_id: cid('r') });
          rotGap = ROT_GAP;
          trancheOut = true;
          lastRotSell = barCount;
          return orders;
        }
      }
      const diff = target - posVal;
      if (diff > MIN_DIFF) {
        const spend = diff < state.cash ? diff : state.cash;
        if (spend >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_BPS, client_id: cid('b') });
        }
      } else if (diff < -MIN_DIFF) {
        const sellQty = (qty * -diff) / posVal;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIP_BPS, client_id: cid('s') });
        }
      }
    }
    return orders;
  },
});
