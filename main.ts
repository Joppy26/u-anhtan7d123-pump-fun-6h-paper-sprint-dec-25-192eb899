// Selective broad-flow momentum on young-but-liquid pump.fun curves.
//
// Idea: most fresh curves die and round-trip fees (~125 bps/side plus tx fees)
// eat small edges, so this bot only buys a curve once real SOL has arrived
// (the 100 bps-of-reserve order cap then allows a meaningful size), several
// distinct buyers are pushing in the same direction, and price is rising
// without going vertical. One entry per mint, small size, hard stop, trailing
// take-profit, and a time stop that recycles the five position slots so the
// >=20 distinct round-trip guardrail is reachable inside a 24h window. If the
// round-trip pace falls behind, entry filters loosen in two steps; if equity
// draws down, size shrinks and eventually new buys halt. Fully deterministic:
// no clock, environment, randomness, or network; ties break on mint address.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MIN_ROUND_TRIP = 11_000_000n; // guardrail is 0.01 SOL; keep a margin
const WINDOW_SLOTS = 400_000; // slots in the kit's 24h dev window, for pace estimation
const FLOW_WINDOW = 300; // slots of trade flow used for confirmation
const FEE_KEEP = 0.9875; // ~95+30 bps curve fees on a sell

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}
interface MintStats {
  creator: string;
  createdSlot: number;
  lastSeen: number;
  trades: TradeRec[];
  prices: { slot: number; p: number }[];
}
interface PositionMeta {
  entrySlot: number;
  peakValue: number; // lamports, estimated net sell value
  entryReserve: number; // real SOL reserve at entry, lamports
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();
const attempts = new Map<string, number>();
const retryAfter = new Map<string, number>();
const boughtBig = new Set<string>(); // filled buys >= guardrail size
const soldOut = new Set<string>(); // filled sells
let firstSlot = -1;
let peakEquity = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated lamports received for selling `tokens` now, fees deducted. */
function sellValue(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n || c.virtual_token_reserves === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  const gross = (vq * t) / (vt + t);
  return Math.max(0, gross * FEE_KEEP - Number(state.txFeeLamports()));
}

function equity(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, pos] of state.positions) total += sellValue(state, mint, pos.token_amount);
  return total;
}

/** 0 = selective, 1 = behind pace, 2 = guardrail at risk. */
function paceTier(state: BotState, slot: number): number {
  const elapsed = slot - firstSlot;
  if (elapsed < 4_000) return 0;
  const projected = new Set<string>([...soldOut].filter((m) => boughtBig.has(m)));
  for (const mint of state.positions.keys()) if (boughtBig.has(mint)) projected.add(mint);
  for (const p of state.pending.values()) if (p.order.side === 'buy') projected.add(p.order.mint);
  const done = projected.size;
  if (done >= 22) return 0;
  const expected = (22 * elapsed) / WINDOW_SLOTS;
  if (elapsed > 280_000 && done < 20) return 2;
  if (done < expected * 0.45 && elapsed > 40_000) return 2;
  if (done < expected * 0.85) return 1;
  return 0;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  biggestBuyer: number;
  creatorBuySol: number;
  ratio: number;
  momentum: number;
}

function flowOf(st: MintStats, slot: number, price: number): Flow {
  const byBuyer = new Map<string, number>();
  let buySol = 0;
  let sellSol = 0;
  let creatorBuySol = 0;
  for (const t of st.trades) {
    if (t.slot < slot - FLOW_WINDOW) continue;
    if (t.buy) {
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
      if (t.user === st.creator) creatorBuySol += t.sol;
    } else {
      sellSol += t.sol;
    }
  }
  let biggestBuyer = 0;
  for (const v of byBuyer.values()) if (v > biggestBuyer) biggestBuyer = v;
  // Momentum versus the oldest price 60..600 slots back (else first price).
  let old = 0;
  for (const rec of st.prices) {
    if (rec.slot <= slot - 60 && rec.slot >= slot - 600) {
      old = rec.p;
      break;
    }
  }
  if (old === 0 && st.prices.length > 0 && slot - st.prices[0].slot > 60) old = st.prices[0].p;
  return {
    buySol,
    sellSol,
    buyers: new Set(byBuyer.keys()),
    biggestBuyer,
    creatorBuySol,
    ratio: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0,
    momentum: old > 0 && price > 0 ? price / old - 1 : 0,
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into round-trip bookkeeping; a refused buy may retry twice.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_ROUND_TRIP) {
        boughtBig.add(f.mint);
      }
      if (f.status === 'filled' && f.side === 'sell') {
        soldOut.add(f.mint);
        meta.delete(f.mint);
      }
      if (f.status !== 'filled' && f.side === 'buy') {
        retryAfter.set(f.mint, slot + 150);
        meta.delete(f.mint);
      }
    }

    // Ingest this batch's events into per-mint flow stats.
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      let st = stats.get(e.mint);
      if (!st) {
        st = { creator: '', createdSlot: slot, lastSeen: slot, trades: [], prices: [] };
        stats.set(e.mint, st);
      }
      st.lastSeen = slot;
      if (e.event === 'CreateEvent') {
        st.creator = e.creator;
        st.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        if (!st.creator) st.creator = e.creator;
        st.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        if (st.trades.length > 160) st.trades.splice(0, st.trades.length - 160);
        const p = priceOf(state, e.mint);
        if (p > 0 && (st.prices.length === 0 || st.prices[st.prices.length - 1].slot < e.slot)) {
          st.prices.push({ slot: e.slot, p });
          if (st.prices.length > 96) st.prices.splice(0, st.prices.length - 96);
        }
        tradedNow.add(e.mint);
      }
    }

    const tier = paceTier(state, slot);
    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
    const sizeScale = drawdown > 0.2 ? 0.25 : drawdown > 0.12 ? 0.5 : 1;

    // ---- exits first: they free slots and cash for entries below ----
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }
    const maxHold = tier === 2 ? 900 : tier === 1 ? 1_100 : 1_200;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      let m = meta.get(mint);
      if (!m) {
        m = { entrySlot: slot, peakValue: cost, entryReserve: Number(curve.real_quote_reserves) };
        meta.set(mint, m);
      }
      const value = sellValue(state, mint, pos.token_amount);
      if (value <= 0) continue;
      if (value > m.peakValue) m.peakValue = value;
      const held = slot - m.entrySlot;
      const st = stats.get(mint);
      const flow = st ? flowOf(st, slot, priceOf(state, mint)) : null;
      const reserveDrained =
        m.entryReserve > 0 && Number(curve.real_quote_reserves) < m.entryReserve * 0.72;
      let sell = false;
      let urgent = false;
      if (value <= cost * 0.90) {
        sell = true; // hard stop
        urgent = value <= cost * 0.76;
      } else if (m.peakValue >= cost * 1.10 && value <= m.peakValue * 0.94) {
        sell = true; // trailing take-profit
      } else if (value >= cost * 1.30) {
        sell = true; // bank a large move before it round-trips
      } else if (held >= maxHold) {
        sell = true; // time stop: recycle the slot
      } else if (reserveDrained && value < cost * 1.05 && held > 120) {
        sell = true; // liquidity leaving under us
      } else if (flow && held > 250 && flow.ratio < 0.42 && flow.sellSol > 0.25 && value < cost * 1.06) {
        sell = true; // flow flipped against a position that never paid
      } else if (flow && held > 650 && value > cost * 0.94 && value < cost * 1.05 && flow.buySol < 0.2) {
        sell = true; // stale: no follow-through, free the slot
      }
      if (sell && orders.length < maxOrders) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: urgent ? 3_000 : 1_500,
        });
        pendingSell.add(mint);
      }
    }

    // ---- entries ----
    const elapsed = slot - firstSlot;
    const halted = drawdown > 0.3 || elapsed > 385_000;
    if (!halted) {
      // Looser tiers trade quality for guardrail pace, but even the desperate
      // tier refuses a vertical chart: buying the top is how a small loss
      // becomes a large one, and the guardrail only needs 0.01 SOL trips.
      const gates =
        tier === 2
          ? { reserve: 1.15, cap: 11_500_000n, buyers: 3, ratio: 0.52, buySol: 0.35, momLo: 0.0, momHi: 1.6, trades: 8, whale: 0.6, creator: 0.4 }
          : tier === 1
            ? { reserve: 1.8, cap: 18_000_000n, buyers: 4, ratio: 0.58, buySol: 0.5, momLo: 0.03, momHi: 1.2, trades: 12, whale: 0.52, creator: 0.32 }
            : { reserve: 4.5, cap: 45_000_000n, buyers: 11, ratio: 0.78, buySol: 1.8, momLo: 0.12, momHi: 0.55, trades: 35, whale: 0.32, creator: 0.12 };
      interface Candidate {
        mint: string;
        score: number;
        cap: bigint;
      }
      const candidates: Candidate[] = [];
      for (const mint of tradedNow) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (boughtBig.has(mint) || soldOut.has(mint)) continue; // one entry per mint
        if ((attempts.get(mint) ?? 0) >= 3) continue;
        if (slot < (retryAfter.get(mint) ?? 0)) continue;
        const curve = state.curves.get(mint);
        const st = stats.get(mint);
        if (!curve || !st || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < gates.reserve || reserveSol > 28) continue; // young but liquid, not near completion
        if (curve.trades < gates.trades) continue;
        const age = slot - st.createdSlot;
        if (age < 60 || age > 30_000) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < gates.cap) continue;
        const flow = flowOf(st, slot, priceOf(state, mint));
        if (flow.buyers.size < gates.buyers) continue;
        if (flow.ratio < gates.ratio || flow.buySol < gates.buySol) continue;
        if (flow.momentum < gates.momLo || flow.momentum > gates.momHi) continue; // rising, not vertical
        if (flow.buySol > 0 && flow.biggestBuyer / flow.buySol > gates.whale) continue;
        if (flow.buySol > 0 && flow.creatorBuySol / flow.buySol > gates.creator) continue;
        const score =
          Math.min(flow.buyers.size, 20) * 0.35 +
          flow.ratio * 3 +
          Math.min(flow.buySol, 6) * 0.5 +
          Math.min(Math.max(flow.momentum, 0), 0.8) * 2.5 -
          Math.max(0, reserveSol - 25) * 0.03;
        candidates.push({ mint, score, cap });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
      // A sell ordered this batch frees its slot only once it fills, so slots
      // stay as committedPositionCount reports them; entries use free slots.
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      for (const cand of candidates) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        const desiredSol = Math.min(0.045, Math.max(0.02, 0.022 + cand.score * 0.003)) * sizeScale;
        let amount = BigInt(Math.floor(desiredSol * SOL));
        const capAmount = (cand.cap * 98n) / 100n;
        if (amount > capAmount) amount = capAmount;
        if (amount < MIN_ROUND_TRIP) {
          if (capAmount < MIN_ROUND_TRIP) continue;
          amount = MIN_ROUND_TRIP;
        }
        if (free < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: amount,
          max_slippage_bps: tier === 2 ? 1_000 : 700,
        });
        attempts.set(cand.mint, (attempts.get(cand.mint) ?? 0) + 1);
        const curve = state.curves.get(cand.mint);
        meta.set(cand.mint, {
          entrySlot: slot,
          peakValue: Number(amount),
          entryReserve: curve ? Number(curve.real_quote_reserves) : 0,
        });
        free -= amount + tx;
        slots -= 1;
      }
    }

    // Occasional deterministic pruning so a 24h stream stays light.
    if (batch.seq % 1_000 === 999) {
      for (const [mint, st] of stats) {
        if (slot - st.lastSeen > 9_000 && !state.positions.has(mint) && !pendingBuy.has(mint)) {
          stats.delete(mint);
        }
      }
    }
    return orders;
  },
});
