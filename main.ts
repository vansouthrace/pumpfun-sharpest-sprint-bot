// Sharpest Sprint: a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea (freshly authored for this competition): the bonding-curve market moves
// in bursts that finish inside the 2-slot latency, so chasing a pump always
// buys the top. This bot therefore does the opposite of chasing: it takes one
// small, early stake in nearly every newborn coin the moment its real reserve
// shows life, then gets out fast on a tight bracket -- a small take-profit, a
// very tight stop, a short time stop -- and only lets the surviving half of a
// winner ride a trailing stop for the rare second leg or migration. The edge
// is not picking winners (nobody can, 2 slots late); it is keeping every loss
// tiny and fee-cheap while staying in the game for the fat right tail.
//
//   * Entry: first batch where a coin's real SOL reserve is >= 0.5 SOL and its
//     price is at or above its creation price, within 600 slots of creation.
//     One buy per coin: min(0.01 SOL, the per-reply size cap).
//   * Exit (per position, multiples are vs the average cost basis, all in
//     integer bigint lamports): sell half at +5%; after that, sell the rest
//     when the price retraces 8% below its peak, or at +200%; hard stop at
//     -1%; time stop after 300 slots held.
//   * Determinism: every decision is a pure function of the hello message and
//     the batches seen so far. No clock, no randomness, no environment reads.
//     All money math is integer bigint; ratios are compared by
//     cross-multiplication, never by floats.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types).

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- Tuned constants (chosen by backtesting on the kit's dev dataset). ----
const ENTRY_RQ_MIN_LAMPORTS = 500_000_000n; // 0.5 SOL of real reserve
const ENTRY_MULT_MIN_BPS = 10_000n; // price at or above creation price
const ENTRY_MAX_AGE_SLOTS = 600; // only newborn coins
const STAKE_LAMPORTS = 10_000_000n; // 0.01 SOL per coin, one buy only
const MIN_BUY_LAMPORTS = 10_000_000n; // a round trip must be >= 0.01 SOL
const TP1_BPS = 10_500n; // +5%: sell half
const TP1_SELL_BPS = 5_000n; // share of tokens sold at TP1
const TP2_BPS = 30_000n; // +200%: sell everything left
const TRAIL_FROM_PEAK_BPS = 9_200n; // after TP1: sell all on an 8% retrace
const STOP_BPS = 9_900n; // -1%: hard stop
const MAX_HOLD_SLOTS = 300; // time stop
const MAX_SLIPPAGE_BPS = 10_000; // wide open: never refuse a fill on slippage

interface CoinTrack {
  createdSlot: number;
  vq0: bigint;
  vt0: bigint;
  decided: boolean; // entry decision made (bought, or skipped for good)
  entrySlot: number; // slot of the buy, -1 when never bought
  peakMultBps: bigint; // peak multiple vs cost basis since entry
  tp1Done: boolean;
}

/** Price multiple vs creation, in bps (10_000 = 1.00x), integer math. */
function priceMultBps(
  vq: bigint,
  vt: bigint,
  vq0: bigint,
  vt0: bigint,
): bigint {
  if (vt === 0n || vq0 === 0n) return 0n;
  return (vq * vt0 * 10_000n) / (vq0 * vt);
}

const watch = new Map<string, CoinTrack>();

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = state.slot;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // A buy rejected for slippage, or a failed transaction, is not a decision:
    // the coin may be reconsidered while it is still young.
    for (const f of batch.fills) {
      if (f.side === 'buy' && (f.status === 'rejected' || f.status === 'failed')) {
        const t = watch.get(f.mint);
        if (t && !state.positions.has(f.mint)) {
          if (f.reason === 'max_slippage' || f.status === 'failed') t.decided = false;
        }
      }
    }

    // Register newborn coins from this batch's events.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && !watch.has(e.mint)) {
        watch.set(e.mint, {
          createdSlot: e.slot,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          decided: false,
          entrySlot: -1,
          peakMultBps: 0n,
          tp1Done: false,
        });
      }
    }

    // ---- Exits first: manage every open position. ----
    // Tokens already promised by pending sells are not sellable again.
    const pendingSell = new Map<string, bigint>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') {
        pendingSell.set(
          po.order.mint,
          (pendingSell.get(po.order.mint) ?? 0n) + BigInt(po.order.token_amount),
        );
      }
    }
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const track = watch.get(mint);
      if (!curve || curve.complete || pos.token_amount === 0n || pos.cost_lamports === 0n) continue;
      const available = pos.token_amount - (pendingSell.get(mint) ?? 0n);
      if (available <= 0n) continue;
      // Multiple of current price vs average cost basis, in bps:
      // price = vq/vt, costPerToken = cost/tokens, mult = vq*tokens/(vt*cost).
      const multBps =
        (curve.virtual_quote_reserves * pos.token_amount * 10_000n) /
        (curve.virtual_token_reserves * pos.cost_lamports);
      if (track && multBps > track.peakMultBps) track.peakMultBps = multBps;
      const age = track ? slot - track.entrySlot : 0;
      let sellTokens = 0n;
      if (multBps >= TP2_BPS) {
        sellTokens = available; // take everything at a big win
      } else if (track && track.tp1Done && multBps * 10_000n <= track.peakMultBps * TRAIL_FROM_PEAK_BPS) {
        sellTokens = available; // trailed off the peak
      } else if (multBps <= STOP_BPS) {
        sellTokens = available; // hard stop
      } else if (track && age > MAX_HOLD_SLOTS) {
        sellTokens = available; // time stop
      } else if (track && !track.tp1Done && multBps >= TP1_BPS) {
        sellTokens = (available * TP1_SELL_BPS) / 10_000n;
        track.tp1Done = true;
      }
      if (sellTokens > 0n) {
        if (orders.length >= maxOrders) break;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // ---- Entries: one small early stake per newborn coin. ----
    for (const e of batch.events) {
      if (orders.length >= maxOrders || room <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const mint = e.mint;
      const track = watch.get(mint);
      if (!track || track.decided) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) {
        // A completed coin can never be bought; stop reconsidering it.
        if (track && curve?.complete) track.decided = true;
        continue;
      }
      const age = slot - track.createdSlot;
      if (age > ENTRY_MAX_AGE_SLOTS) {
        // Too old to ever qualify now; stop reconsidering it every batch.
        track.decided = true;
        continue;
      }
      if (state.positions.has(mint)) continue;
      if ([...state.pending.values()].some((po) => po.order.side === 'buy' && po.order.mint === mint)) continue;
      const multBps = priceMultBps(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        track.vq0,
        track.vt0,
      );
      if (
        age >= 0 &&
        curve.real_quote_reserves >= ENTRY_RQ_MIN_LAMPORTS &&
        multBps >= ENTRY_MULT_MIN_BPS &&
        curve.trades >= 1
      ) {
        const cap = state.maxBuyLamports(mint);
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount >= MIN_BUY_LAMPORTS && free >= amount + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          free -= amount + tx;
          room -= 1;
          track.decided = true;
          track.entrySlot = slot;
          track.peakMultBps = 0n;
        } else {
          track.decided = true; // skipped for good: cap too small or no cash
        }
      }
    }

    // Bound memory: drop long-dead watched coins.
    if (watch.size > 5000) {
      for (const [mint, t] of watch) {
        if (!state.positions.has(mint) && slot - t.createdSlot > 20000) watch.delete(mint);
        if (watch.size <= 4000) break;
      }
    }
    return orders;
  },
});
