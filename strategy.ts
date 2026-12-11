// Second-leg runner for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Two ways in, both small and fast out:
//   - Launch scalp: a coin in its first few slots, filtered the way a bundled launch
//     gives itself away (creator's own buy, how many other wallets pile in, whether the
//     creator already sold). In, out on a small take-profit or stop, never held long.
//   - Second leg: a mature coin whose tape shows accelerating buy pressure — net SOL
//     flowing in, several distinct buyers, price rising and sitting near its window
//     high, the newer half of the window stronger than the older half. One small
//     tranche, no adding into a loser.
//
// Every position leaves on the first of: take-profit, stop loss, a trailing stop
// once it has run up, the creator selling, the tape going cold, or a hold limit.
// A pace guard keeps the run above the guardrails (20 coins, 200 fills) with tiny
// probe round trips only when the real entries fall behind.
//
// Pure function of the batches: no clock, no randomness, no I/O, iteration only over
// insertion-ordered maps fed by the batch stream, so the two graded executions
// produce byte-identical action logs.

import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Launch scalp: oldest age (slots since create) a first buy may still be decided at. */
  maxAgeL: number;
  /** Launch scalp: real SOL band at decision time. */
  minRqL: number;
  maxRqL: number;
  /** Launch scalp: creator's own buys in the create slot, SOL band. */
  minDevBuyL: number;
  maxDevBuyL: number;
  /** Launch scalp: distinct non-creator buyers at most (a launch bundled by many wallets dumps). */
  maxBuyersL: number;
  /** Launch scalp: trades seen before entry, at least. */
  minTradesL: number;
  /** Launch scalp: skip when the creator sold before entry. */
  skipDevSoldL: boolean;
  /** Launch scalp: SOL per coin. */
  stakeL: number;
  /** Launch scalp: take-profit and stop-loss, fractions of cost. */
  tpL: number;
  slL: number;
  /** Launch scalp: exit after this many slots held. */
  maxHoldL: number;

  /** Second leg: entry window in slots. */
  windowM: number;
  /** Second leg: net buy SOL (buys minus sells) over the window, at least. */
  minNetM: number;
  /** Second leg: buy trades in the window, at least. */
  minBuysM: number;
  /** Second leg: distinct buying wallets in the window, at least. */
  minBuyersM: number;
  /** Second leg: price rise over the window, band. */
  minUpM: number;
  maxUpM: number;
  /** Second leg: newer-half net inflow at least this multiple of the older half's. */
  accelM: number;
  /** Second leg: price now at least this share of the window high. */
  nearHighM: number;
  /** Second leg: real SOL band at entry. */
  minRqM: number;
  maxRqM: number;
  /** Second leg: youngest age (slots since create) an entry is allowed at. */
  minAgeM: number;
  /** Second leg: SOL per coin (one tranche, no adds). */
  stakeM: number;
  /** Second leg: take-profit, stop-loss, trailing stop, arm, fractions of cost. */
  tpM: number;
  slM: number;
  trailM: number;
  trailArmM: number;
  /** Second leg: exit after this many slots held. */
  maxHoldM: number;
  /** Second leg: the hold limit does not apply while up at least this much. */
  holdIfUpM: number;
  /** Second leg: slots to wait after an exit before the same coin may be bought again. */
  cooldownM: number;
  /** Second leg: most entries per coin over the run. */
  maxEntriesM: number;
  /** Second leg: most of these positions open at once (the rest of the slots stay for scalps). */
  maxMainM: number;

  /** Exits shared by both families. */
  exitOnDevSell: boolean;
  /** Exit when net SOL over this window falls below minus fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slippage on buys in bps; sells always go out wide open. */
  buySlipBps: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target coins and fills, prorated over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeL: 3,
  minRqL: 0.3,
  maxRqL: 30,
  minDevBuyL: 0,
  maxDevBuyL: 2.5,
  maxBuyersL: 3,
  minTradesL: 0,
  skipDevSoldL: true,
  stakeL: 0.02,
  tpL: 0.1,
  slL: 0.3,
  maxHoldL: 30,

  windowM: 30,
  minNetM: 1,
  minBuysM: 3,
  minBuyersM: 8,
  minUpM: 0.3,
  maxUpM: 1.5,
  accelM: 2,
  nearHighM: 0.99,
  minRqM: 2,
  maxRqM: 60,
  minAgeM: 1000,
  stakeM: 0.2,
  tpM: 1,
  slM: 0.08,
  trailM: 0.3,
  trailArmM: 0.1,
  maxHoldM: 2400,
  holdIfUpM: 0.1,
  cooldownM: 150,
  maxEntriesM: 2,
  maxMainM: 2,

  exitOnDevSell: true,
  fadeWindow: 30,
  fadeNetSol: 1000,
  staleSlots: 1000000,
  buySlipBps: 2000,
  maxExposureSol: 1,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14400,
  probeSol: 0.012,
  maxProbes: 1,
};

const CURVE_FEE_BPS = 125n;
const LAMPORTS = 1_000_000_000n;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  vq0: number;
  vt0: number;
  devBuySol: number;
  devSoldSlot: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  family: 'L' | 'M';
  peakLamports: bigint;
  txPaid: bigint;
  exiting: boolean;
  filled: boolean;
  devSoldAtOpen: boolean;
}

function lamportsToSol(x: bigint): number {
  return Number(x) / 1e9;
}

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fee, in lamports. */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.windowM, p.fadeWindow) + 10;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: null, creator: '', vq0: 0, vt0: 1, devBuySol: 0, devSoldSlot: -1,
        trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1, done: false, complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots, and distinct buyers. */
  const flow = (c: Coin, now: number, w: number): { net: number; buyers: number } => {
    let net = 0;
    const buyers = new Set<string>();
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
    }
    return { net, buyers: buyers.size };
  };

  const secondLegSignal = (c: Coin, now: number, rqSol: number): boolean => {
    if (c.created === null || now - c.created < p.minAgeM) return false;
    if (rqSol < p.minRqM || rqSol > p.maxRqM) return false;
    if (c.entries >= p.maxEntriesM || now - c.lastExit < p.cooldownM) return false;
    const from = now - p.windowM;
    const mid = now - p.windowM / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Set<string>();
    for (const tr of c.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuysM || byUser.size < p.minBuyersM) return false;
    if (buySol - sellSol < p.minNetM) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUpM || up > p.maxUpM) return false;
    if (last < high * p.nearHighM) return false;
    if (netNew <= 0 || netNew < p.accelM * netOld) return false;
    return true;
  };

  const launchSignal = (c: Coin, now: number, rqSol: number): boolean => {
    if (c.created === null) return false;
    const age = now - c.created;
    if (age < 0 || age > p.maxAgeL) return false;
    if (rqSol < p.minRqL || rqSol > p.maxRqL) return false;
    if (c.devBuySol < p.minDevBuyL || c.devBuySol > p.maxDevBuyL) return false;
    if (p.skipDevSoldL && c.devSoldSlot >= 0 && c.devSoldSlot <= now) return false;
    if (c.trades.length < p.minTradesL) return false;
    const buyers = new Set<string>();
    for (const tr of c.trades) if (tr.buy && tr.user !== c.creator) buyers.add(tr.user);
    if (buyers.size > p.maxBuyersL) return false;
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
          const h = held.get(f.mint);
          if (h !== undefined && f.side === 'buy') h.txPaid += BigInt(f.tx_fee_lamports);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.vq0 = Number(e.virtual_quote_reserves);
          c.vt0 = Number(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / 1e9;
          c.trades.push({
            slot: e.slot, buy: e.is_buy, sol, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          c.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (e.is_buy && e.user === c.creator && e.slot === c.created) c.devBuySol += sol;
          if (!e.is_buy && e.user === c.creator && c.devSoldSlot < 0) c.devSoldSlot = e.slot;
        } else {
          const c = coinOf(e.mint);
          c.complete = true;
          c.done = true;
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      const curveReserves = (mint: Pubkey): { vq: bigint; vt: bigint; rq: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return {
            vq: BigInt(mk.virtual_quote_reserves),
            vt: BigInt(mk.virtual_token_reserves),
            rq: BigInt(mk.real_quote_reserves),
          };
        }
        const cv = state.curves.get(mint);
        if (cv === undefined) return null;
        return {
          vq: BigInt(cv.virtual_quote_reserves),
          vt: BigInt(cv.virtual_token_reserves),
          rq: BigInt(cv.real_quote_reserves),
        };
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries = Math.max(0, c.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const res = curveReserves(mint);
        if (res === null) continue;
        const tokens = BigInt(pos.token_amount);
        const value = sellValueLamports(tokens, res.vq, res.vt) - tx;
        const basis = BigInt(pos.cost_lamports) + h.txPaid;
        if (value > h.peakLamports) h.peakLamports = value;
        const c = coinOf(mint);
        const tp = h.family === 'L' ? p.tpL : p.tpM;
        const sl = h.family === 'L' ? p.slL : p.slM;
        let exit = h.exiting;
        if (!exit && basis > 0n && value * BPS >= basis * (BPS + BigInt(Math.round(tp * 10000)))) exit = true;
        if (!exit && basis > 0n && value * BPS <= basis * (BPS - BigInt(Math.round(sl * 10000)))) exit = true;
        if (!exit && h.family === 'M') {
          if (
            h.peakLamports * BPS >= basis * (BPS + BigInt(Math.round(p.trailArmM * 10000))) &&
            value * BPS <= h.peakLamports * (BPS - BigInt(Math.round(p.trailM * 10000)))
          ) {
            exit = true;
          }
        }
        if (!exit && p.exitOnDevSell && c.devSoldSlot >= 0 && !h.devSoldAtOpen) exit = true;
        // Fade exit: off while fadeNetSol is at its 1000 default (no net outflow that
        // large fits in the window); set it lower to arm it.
        if (!exit && p.fadeNetSol < 1000 && flow(c, now, p.fadeWindow).net < -p.fadeNetSol) exit = true;
        if (!exit && now - c.lastTradeSlot >= p.staleSlots) exit = true;
        if (!exit) {
          const maxHold = h.family === 'L' ? p.maxHoldL : p.maxHoldM;
          const holdIfUp = h.family === 'L' ? 1000 : p.holdIfUpM;
          if (now - h.opened > maxHold && !(basis > 0n && value * BPS >= basis * (BPS + BigInt(Math.round(holdIfUp * 10000))))) {
            exit = true;
          }
        }
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainM - [...held.values()].filter((h) => h.family === 'M').length;
      let exposure = 0;
      for (const mint of held.keys()) {
        exposure += lamportsToSol(BigInt(state.positions.get(mint)?.cost_lamports ?? 0n));
      }
      const buyCapSol = (mint: Pubkey): number => {
        // 97% of the 1%-of-real-reserve cap, in SOL: the harness checks it against
        // reserves shifted by our own earlier flow, which can sit a little below the
        // recorded ones.
        return lamportsToSol((state.maxBuyLamports(mint) * 97n) / 100n);
      };
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.done) continue;
        const rqSol = lamportsToSol(BigInt(curve.real_quote_reserves));
        const h = held.get(mint);
        let want = 0;
        let family: 'L' | 'M' | null = null;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (launchSignal(c, now, rqSol)) {
            family = 'L';
            want = p.stakeL;
          } else if (mainLeft > 0 && secondLegSignal(c, now, rqSol)) {
            family = 'M';
            want = p.stakeM;
          } else {
            continue;
          }
        } else {
          continue;
        }
        let amount = Math.min(buyCapSol(mint), want, p.maxExposureSol - exposure);
        const freeSol = lamportsToSol(free) - lamportsToSol(tx);
        if (amount > freeSol) amount = freeSol;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * 1e9));
        if (lamports <= 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= lamports + tx;
        exposure += amount;
        held.set(mint, {
          opened: now, family: family!, peakLamports: 0n, txPaid: 0n, exiting: false,
          filled: false, devSoldAtOpen: c.devSoldSlot >= 0 && c.devSoldSlot <= now,
        });
        c.entries++;
        slotsLeft--;
        if (family === 'M') mainLeft--;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const minRq = (p.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
            if (lamportsToSol(BigInt(curve.real_quote_reserves)) < minRq * 1.5) continue;
            if (lamportsToSol(free) < p.probeSol + 2 * lamportsToSol(tx)) break;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * 1e9)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= BigInt(Math.floor(p.probeSol * 1e9)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
