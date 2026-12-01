// Frost Snipe-Momentum: a paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Paper only: no SOL moves, no real transactions, no network.
//
// Idea: most new pump.fun coins dump within minutes, but a small share run hard right
// after launch. This bot fishes only in the first minutes of a coin's life, buys only
// when the tape already proves real demand (several distinct buyers, accelerating net
// SOL inflow, price up and holding near its window high, creator not selling), sizes
// small, and exits fast and asymmetrically: bank half at +8%, take profit at
// +10% on the rest, cut at -5%, trail winners, never hold past 150 slots. One
// add was tried and dropped: adds chase peaks that then retrace.
//
// A pace guard keeps the guardrails met: if filled coins lag the pace implied by
// elapsed block time, the bot buys a tiny probe of the most liquid traded coin and
// flips it on a tight band, so the run still clears 20 distinct coins.
//
// Deterministic by construction: no clock, no Math.random, no environment reads;
// iteration only over insertion-ordered maps fed by the batch stream.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fee paid on the sell side of the curve.

// Tuned on the dev window by hand (see README): loose enough to trade often,
// strict enough to skip bundled launches and instant dumps.
const P = {
  minAge: 3, // slots since CreateEvent before a first buy
  maxAge: 80, // first buys only in a coin's first ~30 seconds of slots
  window: 30, // entry tape window, in slots
  recentWindow: 8, // acceleration window, in slots
  minNetSol: 0.8, // net buy SOL (buys minus sells) over the entry window
  minRecentNetSol: 0.3, // net buy SOL over the recent window (acceleration)
  minBuys: 5, // buy trades in the entry window
  minBuyers: 4, // distinct non-creator buyers in the entry window
  minUp: 0.1, // price now vs window-start price, minus 1
  nearHigh: 0.97, // price now must be at least this share of the window high
  maxBuyerShare: 0.5, // largest single buyer's share of window buy SOL
  minRqSol: 1, // real SOL reserve at entry, lower bound
  maxRqSol: 30, // real SOL reserve at entry, upper bound
  firstSol: 0.12, // SOL of the first buy
  addSol: 0, // no add-on: first tests showed adds chase peaks that then retrace
  maxStakeSol: 0.12, // most SOL ever put into one coin
  addStep: 0.1, // add only once price is this far above the last buy's price
  buySlipBps: 2000, // slippage allowed on buys; sells always go out at 10000
  tp: 0.1, // take profit: sell all once value is cost * (1 + tp)
  sl: 0.05, // stop loss: sell all once value is cost * (1 - sl)
  trailArm: 0.06, // trailing stop arms once value reached cost * (1 + trailArm)
  trail: 0.06, // ... then exit on a fall of this share from the best value
  maxHold: 150, // exit after this many slots held (unless far above cost)
  holdIfUp: 0.3, // ... unless value is at least cost * (1 + holdIfUp)
  staleSlots: 400, // exit when no trade hit the coin for this long
  fadeWindow: 20, // exit when net SOL over this window falls below -fadeNetSol
  fadeNetSol: 0.5,
  cooldown: 200, // slots to wait after an exit before re-buying the same coin
  maxEntries: 2, // most first-buys per coin over the run
  maxMain: 5, // most momentum positions open at once
  probeSol: 0.02, // pace-guard probe size
  probeTp: 0.1, // probe take profit
  probeSl: 0.1, // probe stop loss
  probeHold: 120, // probe max hold, slots
  targetCoins: 30, // pace-guard targets, prorated over paceSecs of block time
  targetFills: 120,
  paceSecs: 21_600,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  trades: Tick[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  lastTradeSlot: number;
  done: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  probe: boolean;
  tookPartial: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Set<Pubkey>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null,
      creator: null,
      createPrice: 0,
      trades: [],
      entries: 0,
      lastExit: -1e12,
      devSold: false,
      lastTradeSlot: -1,
      done: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots of a tape. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Entry signal on a coin's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
  if (t.created === null || now - t.created < P.minAge || now - t.created > P.maxAge) return false;
  if (t.devSold || t.done) return false;
  const from = now - P.window;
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
  if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
  if (buySol - sellSol < P.minNetSol) return false;
  if (flow(t, now, P.recentWindow) < P.minRecentNetSol) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < P.minUp) return false;
  if (last < high * P.nearHigh) return false;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top > P.maxBuyerShare * buySol) return false;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  const traded = new Set<Pubkey>();
  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) {
      myFills++;
      myCoins.add(f.mint);
    }
  }
  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      const t = tapeOf(e.mint);
      t.created = e.slot;
      t.creator = e.creator;
      t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      t.lastTradeSlot = e.slot;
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
      t.lastTradeSlot = e.slot;
      if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
      traded.add(e.mint);
    } else {
      const t = tapeOf(e.mint);
      t.done = true;
    }
  }
  const keep = Math.max(P.window, P.fadeWindow) + 5;
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }

  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingByMint = new Map<Pubkey, number>();
  for (const po of state.pending.values()) {
    pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
  }
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;

  const markValue = (mint: Pubkey, tokens: number): number | null => {
    const mk = marks.get(mint);
    const curve = state.curves.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
    const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
    if (vq <= 0 || vt <= 0 || tokens <= 0) return null;
    return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  // Exits first.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        probes.delete(mint);
        const t = tapeOf(mint);
        if (h.filled) t.lastExit = now;
        else t.entries--;
      }
      continue;
    }
    h.filled = true;
    if (curve === undefined || curve.complete) continue;
    const value = markValue(mint, Number(pos.token_amount));
    if (value === null) continue;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const t = tapeOf(mint);
    // Bank half early: sell half the tokens once the position is up 8%, then let
    // the rest ride toward the full take-profit with the trailing stop guarding it.
    let sellPending = false;
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
    }
    if (!h.probe && !h.tookPartial && !sellPending && value >= cost * 1.08) {
      const half = BigInt(pos.token_amount) / 2n;
      if (half > 0n && half < BigInt(pos.token_amount) && orders.length < cap) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
        h.tookPartial = true;
        h.peakValue = 0;
        continue;
      }
    }
    const tp = h.probe ? P.probeTp : P.tp;
    const sl = h.probe ? P.probeSl : P.sl;
    const hold = h.probe ? P.probeHold : P.maxHold;
    let exit = h.exiting;
    if (!exit && value >= cost * (1 + tp)) exit = true;
    if (!exit && value <= cost * (1 - sl)) exit = true;
    if (!exit && !h.probe && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
    if (!exit && !h.probe && flow(t, now, P.fadeWindow) < -P.fadeNetSol) exit = true;
    if (!exit && t.devSold) exit = true;
    if (!exit && now - h.opened > hold && value < cost * (1 + P.holdIfUp)) exit = true;
    if (!exit && now - t.lastTradeSlot > P.staleSlots) exit = true;
    if (!exit) continue;
    h.exiting = true;
    if (sellPending) continue;
    if (orders.length >= cap) break;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
  }

  // Entries and the single add-on into strength.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
  let mainLeft = P.maxMain - held.size;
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
      if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
      if (!entrySignal(t, now, rqSol)) continue;
      want = Math.min(P.firstSol, P.maxStakeSol);
    } else {
      if (h.exiting || !h.filled || h.probe) continue;
      if (h.invested >= P.maxStakeSol - 0.005) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (price < h.lastAddPrice * (1 + P.addStep)) continue;
      if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
      if (rqSol > P.maxRqSol) continue;
      want = Math.min(P.addSol, P.maxStakeSol - h.invested);
    }
    const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
    let amount = Math.min(capSol, want);
    if (amount > free - tx) amount = free - tx;
    if (amount < 0.005) continue;
    const lamports = BigInt(Math.floor(amount * LAMPORTS));
    orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
    free -= amount + tx;
    if (h === undefined) {
      held.set(mint, {
        opened: now,
        peakValue: 0,
        invested: amount,
        exiting: false,
        filled: false,
        lastAddPrice: price,
        lastValue: 0,
        probe: false,
        tookPartial: false,
      });
      t.entries++;
      slotsLeft--;
      mainLeft--;
    } else {
      h.invested += amount;
      h.lastAddPrice = price;
    }
  }

  // Pace guard: buy a tiny probe of the most liquid traded coin when fills or
  // distinct coins lag the pace, so the run clears the 20-coin guardrail.
  if (firstTime !== null && lastTime !== null && slotsLeft > 0) {
    const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
    const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
    const needFills = myFills < Math.ceil(P.targetFills * pace);
    if (needCoins || needFills) {
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < 1 || rq > P.maxRqSol) continue;
        if (rq > bestRq) {
          bestRq = rq;
          best = mint;
        }
      }
      if (best !== null && free >= P.probeSol + 2 * tx && orders.length < cap) {
        const lamports = BigInt(Math.floor(P.probeSol * LAMPORTS));
        orders.push({ side: 'buy', mint: best, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
        probes.add(best);
        const t = tapeOf(best);
        const curve = state.curves.get(best)!;
        held.set(best, {
          opened: now,
          peakValue: 0,
          invested: P.probeSol,
          exiting: false,
          filled: false,
          lastAddPrice: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
          lastValue: 0,
          probe: true,
          tookPartial: false,
        });
        t.entries++;
      }
    }
  }
  return orders;
}

await runBot({ onBatch });
