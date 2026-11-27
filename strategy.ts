// surge-ladder: a breakout bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Paper money only: it reads the replay's market
// events as they arrive and decides when to buy, when to sell and how much
// to risk. Nothing here touches a real chain, a wallet or real money.
//
// Idea: most new curves die fast, a few run hard. Enter only a curve that
// has already survived a while and is breaking out — price near its recent
// high after a real run-up, with broad, buy-dominated flow — then ladder
// out: sell half at +40%, half of the rest at +100%, and let the remainder
// ride under a trailing stop. A hard stop, a fade exit and a time limit cut
// the losers. Tiny probe round trips keep the run above the guardrail pace
// (at least 20 coins with a round trip of at least 0.01 SOL) when the main
// signal goes quiet.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream, so
// two runs on the same data produce the same action log.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Breakout lookback in slots. */
  window: number;
  /** Flow lookback in slots for entries and adds. */
  flowWindow: number;
  /** Flow lookback in slots for the fade exit. */
  fadeWindow: number;
  /** Net buy SOL (buys minus sells) over the flow window to enter. */
  minNetSol: number;
  /** Buy trades in the entry window. */
  minBuys: number;
  /** Distinct buying wallets in the entry window. */
  minBuyers: number;
  /** Buys as a share of all volume in the entry window. */
  minBuyShare: number;
  /** Price now over price at the window start, minus 1: at least this run-up. */
  minRunUp: number;
  /** Upper bound on that run-up: skip curves that already ran too far. */
  maxRunUp: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL of the first buy of a position. */
  firstSol: number;
  /** SOL of each add-on buy. */
  addSol: number;
  /** Most SOL into one position in total. */
  maxInvestSol: number;
  /** Add only once the price is this much above the last buy's price. */
  addStep: number;
  /** Add only while net SOL over the flow window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell half at this gain over cost (1.40 = +40%). */
  tp1: number;
  /** Sell half of the rest at this gain over cost (2.00 = +100%). */
  tp2: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: sell all once value falls this far below its peak. */
  trail: number;
  /** Hard stop: sell all once value falls this far below cost. */
  stopLoss: number;
  /** Fade exit: sell all once net SOL over the fade window is below this. */
  fadeNetSol: number;
  /** Exit after this many slots held (unless well up). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of the position cap is for probes). */
  maxMain: number;
  /** Guardrail pacing: targets for the run, paced by elapsed block time. */
  targetCoins: number;
  targetFills: number;
  /** Seconds of block time the pace targets are spread over (the final window is 6h). */
  paceSecs: number;
  /** SOL of a probe buy. */
  probeSol: number;
  /** Most probes open at once. */
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// Settings traded with. Chosen on the dev window with the kit's local
// grader, preferring flat regions over a single sharp best cell. Sweep
// findings (local sim, 24h dev window, 128k events): the first cut lost
// -1.86 SOL; selectivity paid (minRunUp 0.25, minAge 800, window 90),
// pyramiding lost money (maxInvestSol equals firstSol, so no adds), and a
// 5-slot fade exit cut losers far earlier than the 20-slot one. Final dev
// sim: about breakeven (-0.01 SOL, 69 trips, 16 wins, max drawdown 1.3%).
// The final window is unseen data, so no dev number promises anything.
export const DEFAULT_PARAMS: Params = {
  window: 90,
  flowWindow: 30,
  fadeWindow: 5,
  minNetSol: 0.5,
  minBuys: 4,
  minBuyers: 4,
  minBuyShare: 0.6,
  minRunUp: 0.25,
  maxRunUp: 1.5,
  nearHigh: 0.99,
  minRqSol: 1,
  maxRqSol: 80,
  minAge: 800,
  firstSol: 0.08,
  addSol: 0.08,
  maxInvestSol: 0.08,
  addStep: 0.05,
  addNetSol: 0.3,
  minBuySol: 0.01,
  buySlipBps: 1500,
  tp1: 1.4,
  tp2: 2.0,
  trailArm: 0.25,
  trail: 0.25,
  stopLoss: 0.25,
  fadeNetSol: -0.5,
  maxHold: 1500,
  holdIfUp: 0.5,
  cooldown: 120,
  maxEntries: 1,
  maxMain: 4,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 5,
};

const LAMPORTS = 1e9;
/** Curve fee (protocol + creator fallback) charged on the trade itself. */
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  tp1Done: boolean;
  tp2Done: boolean;
  /** A sell-all is decided; re-send it until it fills. */
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
}

type PendingSell = 'tp1' | 'tp2' | 'all';

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** A sell this bot sent and is waiting on, by mint. */
  const pendingSell = new Map<Pubkey, PendingSell>();
  /** Probe round trips in flight, by mint: 'buy' until its buy lands, then 'sell'. */
  const probes = new Map<Pubkey, 'buy' | 'sell'>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.flowWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < p.minBuyShare) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minRunUp || up > p.maxRunUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        // Settle a ladder sell this bot sent: mark the rung done on a fill,
        // clear the wait on a reject/fail so the next batch retries it.
        if (f.side === 'sell' && !f.client_id.startsWith('_')) {
          const kind = pendingSell.get(f.mint);
          if (kind !== undefined) {
            pendingSell.delete(f.mint);
            if (f.status === 'filled') {
              const h = held.get(f.mint);
              if (h !== undefined) {
                if (kind === 'tp1') h.tp1Done = true;
                else if (kind === 'tp2') h.tp2Done = true;
              }
            }
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Mark-to-market sell value of `tokens` on this curve, curve + tx fees deducted. */
      const sellValue = (tokens: number, vq: number, vt: number): number => {
        if (tokens <= 0 || vt + tokens <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: laddered take-profits, then the whole-position exits.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        if (sellPending.has(mint) || pendingSell.has(mint)) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = sellValue(tokens, vq, vt);
        if (value > h.peakValue) h.peakValue = value;
        const t = tapeOf(mint);
        const riding = rqSol >= p.maxRqSol;
        let sellAll = h.exiting;
        if (!sellAll && value < cost * (1 - p.stopLoss)) sellAll = true;
        if (!sellAll && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) sellAll = true;
        if (!sellAll && !riding && flow(t, now, p.fadeWindow) < p.fadeNetSol) sellAll = true;
        if (!sellAll && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) sellAll = true;
        if (orders.length >= cap) break;
        if (sellAll) {
          h.exiting = true;
          if (value <= tx) continue;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          pendingSell.set(mint, 'all');
          continue;
        }
        // Ladder rungs: each sells half of what is held, once, on its fill.
        if (!h.tp1Done && value >= cost * p.tp1) {
          const half = pos.token_amount / 2n;
          if (sellValue(Number(half), vq, vt) > 3 * tx) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            pendingSell.set(mint, 'tp1');
          }
        } else if (h.tp1Done && !h.tp2Done && value >= cost * p.tp2) {
          const half = pos.token_amount / 2n;
          if (sellValue(Number(half), vq, vt) > 3 * tx) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            pendingSell.set(mint, 'tp2');
          }
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, phase] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (phase !== 'buy' || curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, 'sell');
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const h of held.values()) exposure += h.invested;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.firstSol, p.maxInvestSol);
        } else {
          // Pyramid into strength only: the position is held, the price stepped
          // up from the last add, and net SOL still flows in.
          if (h.exiting || !h.filled || h.invested >= p.maxInvestSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.flowWindow) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.maxInvestSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            tp1Done: false,
            tp2Done: false,
            exiting: false,
            filled: false,
            lastAddPrice: price,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, 'buy');
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
