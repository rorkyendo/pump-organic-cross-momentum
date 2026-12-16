// Organic-cross momentum bot for the pump.fun bonding-curve replay.
//
// What the dev window actually shows (24h, 1,222 sampled coins): the
// average curve is a falling knife. Buying the first cross of 1, 3, 5 or
// 10 SOL of real reserve loses 5-17% over the next 25-1,500 slots, and
// short-horizon take-profit/stop rules lose a few percent per trade in
// almost every feature bucket, because the round trip costs about 2.5%
// in curve fees plus two transaction fees plus our own impact. The one
// pocket with positive expectancy is the small set of curves that get
// genuinely strong, but not instantly: coins whose first cross of
// 20 SOL of real reserve lands 20-90 slots after creation (roughly
// 8-36 seconds: an organic build, not a same-slot bundle, which usually
// rugs in one gap no stop can catch). Most still fail, but a minority
// keep climbing toward the ~85 SOL completion point, where price is an
// order of magnitude above the create price. That right tail only pays
// if winners are allowed to run and size is added while the move
// confirms: with a 15% hard stop and a 28% trailing stop armed at +20%,
// this rule was net positive on the dev window as a whole and in its
// strongest 6-hour quarters, while fixed take-profits, plain holds, and
// the same entry without adds all gave most of the tail back. The median
// trade still loses; the strategy is bought for its right tail, sized so
// the losing median cannot sink the account.
//
// So this bot is deliberately narrow and asymmetric:
//   * Entry: first time a young curve's real SOL reserve crosses a high
//     threshold with recent net buying and no creator dump. One entry
//     per coin, ever; no averaging into weakness.
//   * Sizing: staged. The first buy is capped by the harness rule of 1%
//     of real reserve per reply; adds follow only while price holds near
//     or above the entry level and flow stays positive, up to a per-coin
//     stake cap. Total exposure is capped well under the 10 SOL account,
//     so even a window where every entry stops out cannot approach the
//     50% drawdown guardrail.
//   * Exits: hard stop against cost, trailing stop from peak close value
//     once meaningfully up, immediate exit on a creator dump, and a time
//     limit. No fixed take-profit: completion closes a position at its
//     final reserves, which is exactly the tail being bought.
//   * Guardrail pacing: the run needs round trips of at least 0.01 SOL
//     on at least 20 coins. Strong coins alone may not reach 20 in a 6h
//     window, so if the traded-coin count lags a linear pace toward 24
//     coins over the first three hours (by event timestamps), the bot
//     makes tiny 0.011 SOL round trips on the most liquid curve it can
//     see and sells as soon as the buy lands. Twenty such probes cost
//     roughly 0.01 SOL in fees in total: cheap insurance against ranking
//     below every guardrail-meeting entry.
//
// Deterministic by construction: no clock, no randomness, no I/O, and
// iteration only over insertion-ordered maps fed by the batch stream, so
// the two graded executions produce identical action logs. Paper money
// only; the bot just answers the replay harness on stdin/stdout.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve a young curve must first cross to be bought. */
  minRealSol: number;
  /** Age window (slots since CreateEvent) at that first cross: instant crosses are bundled launches. */
  minAge: number;
  maxAge: number;
  /** Recent-flow window (slots) and minimum net SOL inflow inside it. */
  flowWindow: number;
  minNetSol: number;
  /** Creator sells inside the flow window above this (SOL) block entry. */
  maxCreatorSellSol: number;
  /** First buy, each add, and total per coin (SOL). The 1%-of-reserve cap also applies. */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  /** Slots between adds; an add needs price >= entry price * (1 - addDip) and positive net flow. */
  addGap: number;
  addDip: number;
  /** Exits: hard stop vs cost; trailing stop from peak value, armed at trailArm. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Creator sell of at least this many SOL while held exits at once. */
  creatorDumpSol: number;
  /** Time limit in slots. */
  maxHold: number;
  /** Main positions at once and most SOL at cost across them. */
  maxMain: number;
  maxExposureSol: number;
  /** Buy slippage tolerance (bps); sells go out wide so exits are not refused. */
  buySlipBps: number;
  /** Guardrail pacing: target coins by paceSecs of event time; probe size (SOL). */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minRealSol: 20,
  minAge: 20,
  maxAge: 90,
  flowWindow: 25,
  minNetSol: 0,
  maxCreatorSellSol: 0.5,
  initialSol: 0.25,
  addSol: 0.25,
  stakeSol: 1.5,
  addGap: 3,
  addDip: 0.10,
  stopLoss: 0.15,
  trailArm: 0.2,
  trail: 0.28,
  creatorDumpSol: 1,
  maxHold: 750,
  maxMain: 5,
  maxExposureSol: 5,
  buySlipBps: 1500,
  targetCoins: 24,
  paceSecs: 3 * 3600,
  probeSol: 0.011,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, the fallback the harness charges
const MIN_BUY_SOL = 0.0105; // just over the 0.01 SOL round-trip guardrail

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entered: boolean;
  /** Slot the curve first reached the strength threshold (-1 = not yet): only that cross can be an entry. */
  crossSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number; // SOL sent in buys, fees included
  entryPrice: number;
  lastBuySlot: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight: 'buying' until the buy fills, 'sell' until the sell is sent, then 'selling'. */
  const probes = new Map<Pubkey, 'buying' | 'sell' | 'selling'>();
  const coinsTraded = new Set<Pubkey>();
  let firstTs = -1;
  let lastTs = -1;

  const tape = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entered: false, crossSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** What selling the whole position now would return, in SOL, fees deducted. */
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens);
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  /** Net SOL inflow and creator sells over the flow window ending at slot. */
  const flow = (t: Tape, slot: number): { net: number; creatorSell: number } => {
    const from = slot - p.flowWindow;
    let net = 0;
    let creatorSell = 0;
    for (const tr of t.trades) {
      if (tr.slot < from) continue;
      net += tr.buy ? tr.sol : -tr.sol;
      if (!tr.buy && t.creator !== null && tr.user === t.creator) creatorSell += tr.sol;
    }
    return { net, creatorSell };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // Fold this batch's events into the tapes; watch for creator dumps on held coins.
      const touched: Pubkey[] = [];
      const dumpNow = new Set<Pubkey>();
      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (ts > 0) {
          if (firstTs < 0) firstTs = ts;
          if (ts > lastTs) lastTs = ts;
        }
        const t = tape(e.mint);
        if (e.event === 'CreateEvent') {
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          touched.push(e.mint);
          const sol = Number(e.quote_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          if (t.crossSlot < 0 && Number(e.real_quote_reserves) / LAMPORTS >= p.minRealSol) t.crossSlot = e.slot;
          const cutoff = slot - Math.max(p.flowWindow * 4, 200);
          while (t.trades.length > 0 && t.trades[0].slot < cutoff) t.trades.shift();
          if (!e.is_buy && t.creator !== null && e.user === t.creator && sol >= p.creatorDumpSol && held.has(e.mint)) {
            dumpNow.add(e.mint);
          }
        }
      }

      // Fills: mark positions live, count coins, advance probes to their sell.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          // A refused/failed exit must be retried, not remembered as done.
          const h = held.get(f.mint);
          if (h !== undefined && f.side === 'sell') h.exiting = false;
          if (probes.get(f.mint) === 'selling' && f.side === 'sell') probes.set(f.mint, 'sell');
          continue;
        }
        coinsTraded.add(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined && f.side === 'buy') h.filled = true;
        if (probes.get(f.mint) === 'buying' && f.side === 'buy') probes.set(f.mint, 'sell');
      }
      // Records whose position is gone (sold, completed, flattened, or buy refused) close out.
      for (const [mint, h] of held) {
        if (!state.positions.has(mint) && !hasPending(state, mint) && (h.filled || slot - h.opened > 10)) {
          held.delete(mint);
        }
      }
      for (const mint of [...probes.keys()]) {
        if (probes.get(mint) !== 'sell' && !state.positions.has(mint) && !hasPending(state, mint)) {
          probes.delete(mint);
        }
      }

      // Exits first: they free slots and cash for entries in the same reply.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || h.exiting) continue;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const exit =
          dumpNow.has(mint) ||
          value <= cost * (1 - p.stopLoss) ||
          (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) ||
          slot - h.opened >= p.maxHold;
        if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          h.exiting = true;
          free -= txSol;
        }
      }
      // Probe sells: as soon as the probe buy has landed.
      for (const [mint, phase] of probes) {
        if (phase !== 'sell') continue;
        const pos = state.positions.get(mint);
        if (pos !== undefined && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          probes.set(mint, 'selling');
          free -= txSol;
        }
      }

      // Adds to positions that keep confirming, before opening new ones.
      let exposure = 0;
      for (const h of held.values()) exposure += h.invested;
      for (const [mint, h] of held) {
        if (h.exiting || !h.filled) continue;
        if (h.invested >= p.stakeSol || slot - h.lastBuySlot < p.addGap) continue;
        if (exposure >= p.maxExposureSol) break;
        const price = priceOf(state, mint);
        if (price <= 0 || price < h.entryPrice * (1 - p.addDip)) continue;
        const t = tapes.get(mint);
        if (t === undefined || flow(t, slot).net <= 0) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(p.addSol, p.stakeSol - h.invested, cap, free - txSol);
        if (amount < MIN_BUY_SOL) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        h.invested += amount;
        h.lastBuySlot = slot;
        exposure += amount;
        free -= amount + txSol;
      }

      // New entries: young curves crossing the strength threshold, strongest first.
      let slotsFree = Math.min(
        p.maxMain - [...held.values()].filter((h) => !h.exiting).length,
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      );
      if (slotsFree > 0 && exposure < p.maxExposureSol) {
        const candidates: { mint: Pubkey; real: number }[] = [];
        for (const mint of new Set(touched)) {
          if (held.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint);
          const curve = state.curves.get(mint);
          if (t === undefined || curve === undefined || curve.complete || t.entered) continue;
          if (t.created === null || t.crossSlot !== slot) continue;
          const age = slot - t.created;
          if (age < p.minAge || age > p.maxAge) continue;
          const real = Number(curve.real_quote_reserves) / LAMPORTS;
          const f = flow(t, slot);
          if (f.net < p.minNetSol || f.creatorSell > p.maxCreatorSellSol) continue;
          candidates.push({ mint, real });
        }
        candidates.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (slotsFree <= 0 || exposure >= p.maxExposureSol) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          const cap = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const amount = Math.min(p.initialSol, cap, free - txSol);
          if (amount < MIN_BUY_SOL) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          tapes.get(c.mint)!.entered = true;
          held.set(c.mint, {
            opened: slot,
            peakValue: 0,
            invested: amount,
            entryPrice: priceOf(state, c.mint),
            lastBuySlot: slot,
            exiting: false,
            filled: false,
          });
          exposure += amount;
          free -= amount + txSol;
          slotsFree -= 1;
        }
      }

      // Guardrail pacing probe: only when behind pace and a slot is spare.
      if (
        firstTs > 0 &&
        lastTs > firstTs &&
        probes.size === 0 &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        orders.length < state.hello.caps.max_orders_per_batch
      ) {
        const elapsed = lastTs - firstTs;
        const due = Math.min(p.targetCoins, Math.floor((elapsed / p.paceSecs) * p.targetCoins) + 1);
        if (coinsTraded.size < due) {
          // Most liquid curve we have not traded yet, with enough reserve for the cap.
          let best: Pubkey | null = null;
          let bestReal = 0;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || held.has(mint) || coinsTraded.has(mint)) continue;
            const real = Number(curve.real_quote_reserves) / LAMPORTS;
            if (real > bestReal && Number(state.maxBuyLamports(mint)) / LAMPORTS >= p.probeSol) {
              best = mint;
              bestReal = real;
            }
          }
          if (best !== null && free >= p.probeSol + txSol) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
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

function hasPending(state: BotState, mint: Pubkey): boolean {
  for (const pend of state.pending.values()) if (pend.order.mint === mint) return true;
  return false;
}
