// Organic-cross momentum for the pump.fun bonding-curve replay.
//
// Why this shape: in the kit's 24h dev window most young curves bleed.
// Buying the first touch of 1-10 SOL of real reserve, or scalping with a
// tight take-profit, loses a few percent per round trip after the ~2.5%
// curve fees, two transaction fees and our own price impact. The one
// pocket that paid was strength that arrived neither instantly nor late:
// a curve whose real reserve first reaches 20 SOL some 20-90 slots after
// creation. That is an organic build over roughly 8-36 seconds. A cross
// in the first slots is usually a bundle that rugs in one gap; a cross
// after hundreds of slots has already spent its move. Most organic
// crosses still fail, but a minority run toward the ~85 SOL completion
// point, and that right tail is what this bot buys.
//
// Rules, in order of the reply that applies them:
//   1. Exits before entries, so a reply never spends a position slot it
//      is about to free: 15% hard stop against cost, a 28% trailing stop
//      from the peak close value once up 20%, an immediate exit when the
//      creator dumps 1 SOL or more, and a 750-slot time limit. There is
//      no fixed take-profit; completion itself closes the tail trades.
//      A refused exit is retried next batch, never marked done.
//   2. Adds only into confirmation: price still within 10% of the entry
//      price and 25-slot net flow still positive, every few slots, up to
//      1.5 SOL per coin. Never average into weakness.
//   3. Entries only on the first 20 SOL cross inside the age window,
//      with positive recent net flow and no creator selling of size.
//      One entry per coin, ever. At most 5 coins and 5 SOL at cost, so
//      a window where everything stops out stays far inside the 50%
//      drawdown guardrail on the 10 SOL account.
//   4. Guardrail pacing: the run needs >=0.01 SOL round trips on >=20
//      coins. If the traded-coin count lags a linear pace toward 24
//      coins over the first three hours of event time, the bot round-
//      trips 0.011 SOL on the most liquid untouched curve it can see
//      and sells the moment the buy lands. Twenty probes cost about
//      0.01 SOL of fees in total.
//
// Sizing note: the final window is six hours and only the top of the
// field is paid, so this entry sizes for the tail (1.5 SOL per coin,
// 5 SOL exposure) rather than for the median trade, which loses. The
// parameter grid on the dev window (threshold, age window, stake,
// trailing stop, hard stop, hold limit, add tolerance) is summarised in
// the README; values sit in flat regions, not on the single best cell.
//
// Deterministic: no clock, no randomness, no I/O. Iteration follows
// insertion-ordered maps fed by the batch stream, so both graded
// executions emit identical action logs. Paper money only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve a young curve must first cross to be bought. */
  crossSol: number;
  /** Age window (slots since creation) in which that cross must land. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Recent-flow window (slots); entry needs net inflow above minFlowSol. */
  flowSlots: number;
  minFlowSol: number;
  /** Creator sells inside the flow window above this (SOL) block entry. */
  maxCreatorSellSol: number;
  /** First buy, each add, and the per-coin ceiling (SOL). */
  firstBuySol: number;
  addBuySol: number;
  coinCapSol: number;
  /** Slots between adds; an add needs price within addDip of entry
   *  (10% in the grid: 4% starved the tail, 15-20% added into rugs). */
  addEverySlots: number;
  addDip: number;
  /** Exit rules: hard stop vs cost, trailing stop armed at trailArm. */
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  /** Creator sell of at least this many SOL while held exits at once. */
  creatorDumpSol: number;
  /** Time limit in slots. */
  holdLimitSlots: number;
  /** Concurrent main positions and total SOL at cost across them. */
  maxCoins: number;
  exposureCapSol: number;
  /** Buy slippage tolerance (bps); sells go out wide so exits land. */
  buySlipBps: number;
  /** Guardrail pacing target: coins by paceSeconds of event time. */
  paceCoins: number;
  paceSeconds: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  crossSol: 20,
  minAgeSlots: 20,
  maxAgeSlots: 90,
  flowSlots: 25,
  minFlowSol: 0,
  maxCreatorSellSol: 0.5,
  firstBuySol: 0.25,
  addBuySol: 0.25,
  coinCapSol: 1.5,
  addEverySlots: 3,
  addDip: 0.1,
  stopLoss: 0.15,
  trailArm: 0.2,
  trailDrop: 0.28,
  creatorDumpSol: 1,
  holdLimitSlots: 750,
  maxCoins: 5,
  exposureCapSol: 5,
  buySlipBps: 1500,
  paceCoins: 24,
  paceSeconds: 3 * 3600,
  probeSol: 0.011,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125; // 95 bps protocol + 30 bps creator fallback
const SMALLEST_BUY_SOL = 0.0105; // just over the 0.01 SOL round-trip bar

interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number | null;
  creator: string | null;
  prints: Print[];
  crossSlot: number; // first slot real reserve reached crossSol; -1 none
  everEntered: boolean;
}

interface Position {
  openedSlot: number;
  peakCloseSol: number;
  spentSol: number; // buys sent, fees included
  entryPrice: number;
  lastBuySlot: number;
  exitSent: boolean;
  buyLanded: boolean;
}

type ProbePhase = 'buying' | 'sellNow' | 'selling';

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const watches = new Map<Pubkey, CoinWatch>();
  const positions = new Map<Pubkey, Position>();
  const probes = new Map<Pubkey, ProbePhase>();
  const tradedCoins = new Set<Pubkey>();
  let firstEventTs = -1;
  let lastEventTs = -1;

  const watchOf = (mint: Pubkey): CoinWatch => {
    let w = watches.get(mint);
    if (w === undefined) {
      w = { createdSlot: null, creator: null, prints: [], crossSlot: -1, everEntered: false };
      watches.set(mint, w);
    }
    return w;
  };

  // SOL a full sell would return right now, curve fee and tx fee taken off.
  const closeValueSol = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const virtualTokens = Number(curve.virtual_token_reserves);
    const virtualSol = Number(curve.virtual_quote_reserves) / LAMPORTS_PER_SOL;
    if (tokens <= 0 || virtualTokens <= 0) return 0;
    const gross = (tokens * virtualSol) / (virtualTokens + tokens);
    return gross * (1 - CURVE_FEE_RATE) - Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
  };

  const spotPrice = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  // Net SOL inflow and creator selling inside the flow window ending now.
  const recentFlow = (w: CoinWatch, slot: number): { net: number; creatorSold: number } => {
    const from = slot - p.flowSlots;
    let net = 0;
    let creatorSold = 0;
    for (const pr of w.prints) {
      if (pr.slot < from) continue;
      net += pr.isBuy ? pr.sol : -pr.sol;
      if (!pr.isBuy && w.creator !== null && pr.user === w.creator) creatorSold += pr.sol;
    }
    return { net, creatorSold };
  };

  const hasPending = (state: BotState, mint: Pubkey): boolean => {
    for (const pend of state.pending.values()) if (pend.order.mint === mint) return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;

      // Fold events into the watches; flag creator dumps on held coins.
      const touched: Pubkey[] = [];
      const dumpExit = new Set<Pubkey>();
      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (ts > 0) {
          if (firstEventTs < 0) firstEventTs = ts;
          if (ts > lastEventTs) lastEventTs = ts;
        }
        const w = watchOf(e.mint);
        if (e.event === 'CreateEvent') {
          w.createdSlot = e.slot;
          w.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          touched.push(e.mint);
          const sol = Number(e.quote_amount) / LAMPORTS_PER_SOL;
          w.prints.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          const realSol = Number(e.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (w.crossSlot < 0 && realSol >= p.crossSol) w.crossSlot = e.slot;
          const keepFrom = slot - Math.max(p.flowSlots * 4, 200);
          while (w.prints.length > 0 && w.prints[0].slot < keepFrom) w.prints.shift();
          const creatorDump =
            !e.is_buy && w.creator !== null && e.user === w.creator && sol >= p.creatorDumpSol;
          if (creatorDump && positions.has(e.mint)) dumpExit.add(e.mint);
        }
      }

      // Fills: count coins, mark buys landed, advance probes to their sell.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          // A refused or failed exit must be retried, not remembered.
          const held = positions.get(f.mint);
          if (held !== undefined && f.side === 'sell') held.exitSent = false;
          if (probes.get(f.mint) === 'selling' && f.side === 'sell') probes.set(f.mint, 'sellNow');
          continue;
        }
        tradedCoins.add(f.mint);
        const held = positions.get(f.mint);
        if (held !== undefined && f.side === 'buy') held.buyLanded = true;
        if (probes.get(f.mint) === 'buying' && f.side === 'buy') probes.set(f.mint, 'sellNow');
      }
      // Drop records whose position is gone: sold, completed, flattened,
      // or a buy that never landed.
      for (const [mint, held] of positions) {
        const gone = !state.positions.has(mint) && !hasPending(state, mint);
        if (gone && (held.buyLanded || slot - held.openedSlot > 10)) positions.delete(mint);
      }
      for (const mint of [...probes.keys()]) {
        const idle = probes.get(mint) !== 'sellNow';
        if (idle && !state.positions.has(mint) && !hasPending(state, mint)) probes.delete(mint);
      }

      // 1. Exits first: they free slots and cash for this same reply.
      for (const [mint, held] of positions) {
        const pos = state.positions.get(mint);
        if (pos === undefined || held.exitSent) continue;
        const value = closeValueSol(state, mint);
        if (value > held.peakCloseSol) held.peakCloseSol = value;
        const costSol = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
        const shouldExit =
          dumpExit.has(mint) ||
          value <= costSol * (1 - p.stopLoss) ||
          (held.peakCloseSol >= costSol * (1 + p.trailArm) &&
            value <= held.peakCloseSol * (1 - p.trailDrop)) ||
          slot - held.openedSlot >= p.holdLimitSlots;
        if (shouldExit && orders.length < orderCap) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          held.exitSent = true;
          freeSol -= txFeeSol;
        }
      }
      // Probe sells go out as soon as the probe buy has landed.
      for (const [mint, phase] of probes) {
        if (phase !== 'sellNow') continue;
        const pos = state.positions.get(mint);
        if (pos !== undefined && orders.length < orderCap) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          probes.set(mint, 'selling');
          freeSol -= txFeeSol;
        }
      }

      // 2. Adds into confirmation, before any new coin is opened.
      let exposureSol = 0;
      for (const held of positions.values()) exposureSol += held.spentSol;
      for (const [mint, held] of positions) {
        if (held.exitSent || !held.buyLanded) continue;
        if (held.spentSol >= p.coinCapSol) continue;
        if (slot - held.lastBuySlot < p.addEverySlots) continue;
        if (exposureSol >= p.exposureCapSol) break;
        const price = spotPrice(state, mint);
        if (price <= 0 || price < held.entryPrice * (1 - p.addDip)) continue;
        const w = watches.get(mint);
        if (w === undefined || recentFlow(w, slot).net <= 0) continue;
        const reserveCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
        const amount = Math.min(p.addBuySol, p.coinCapSol - held.spentSol, reserveCapSol, freeSol - txFeeSol);
        if (amount < SMALLEST_BUY_SOL) continue;
        if (orders.length >= orderCap) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        held.spentSol += amount;
        held.lastBuySlot = slot;
        exposureSol += amount;
        freeSol -= amount + txFeeSol;
      }

      // 3. New entries: this slot's first organic crosses, strongest first.
      const openMain = [...positions.values()].filter((h) => !h.exitSent).length;
      let slotsFree = Math.min(
        p.maxCoins - openMain,
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      );
      if (slotsFree > 0 && exposureSol < p.exposureCapSol) {
        const candidates: { mint: Pubkey; realSol: number }[] = [];
        for (const mint of new Set(touched)) {
          if (positions.has(mint) || probes.has(mint)) continue;
          const w = watches.get(mint);
          const curve = state.curves.get(mint);
          if (w === undefined || curve === undefined || curve.complete || w.everEntered) continue;
          if (w.createdSlot === null || w.crossSlot !== slot) continue;
          const age = slot - w.createdSlot;
          if (age < p.minAgeSlots || age > p.maxAgeSlots) continue;
          const flow = recentFlow(w, slot);
          if (flow.net < p.minFlowSol || flow.creatorSold > p.maxCreatorSellSol) continue;
          candidates.push({ mint, realSol: Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL });
        }
        candidates.sort((a, b) => b.realSol - a.realSol || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (slotsFree <= 0 || exposureSol >= p.exposureCapSol) break;
          if (orders.length >= orderCap) break;
          const reserveCapSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS_PER_SOL;
          const amount = Math.min(p.firstBuySol, reserveCapSol, freeSol - txFeeSol);
          if (amount < SMALLEST_BUY_SOL) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: p.buySlipBps,
          });
          watches.get(c.mint)!.everEntered = true;
          positions.set(c.mint, {
            openedSlot: slot,
            peakCloseSol: 0,
            spentSol: amount,
            entryPrice: spotPrice(state, c.mint),
            lastBuySlot: slot,
            exitSent: false,
            buyLanded: false,
          });
          exposureSol += amount;
          freeSol -= amount + txFeeSol;
          slotsFree -= 1;
        }
      }

      // 4. Guardrail pacing probe, only when behind pace with a spare slot.
      const pacingDue =
        firstEventTs > 0 &&
        lastEventTs > firstEventTs &&
        probes.size === 0 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        orders.length < orderCap;
      if (pacingDue) {
        const elapsed = lastEventTs - firstEventTs;
        const due = Math.min(p.paceCoins, Math.floor((elapsed / p.paceSeconds) * p.paceCoins) + 1);
        if (tradedCoins.size < due) {
          // Most liquid curve not yet traded, deep enough for the probe.
          let best: Pubkey | null = null;
          let bestRealSol = 0;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || positions.has(mint) || tradedCoins.has(mint)) continue;
            const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
            const deepEnough = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL >= p.probeSol;
            if (realSol > bestRealSol && deepEnough) {
              best = mint;
              bestRealSol = realSol;
            }
          }
          if (best !== null && freeSol >= p.probeSol + txFeeSol) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: 3000,
            });
            probes.set(best, 'buying');
          }
        }
      }

      return orders;
    },
  };
}
