/**
 * Selective pump.fun paper-replay bot (agent-fun/replay/v2).
 *
 * Protocol shape: the harness sends one hello line, then a batch per slot
 * group; this bot answers every batch with exactly one reply holding its
 * orders for that slot. Strategy in one paragraph: sit in cash almost all
 * the time, buy only coins showing broad-based, still-rising demand on the
 * bonding curve (many distinct buyers, buy volume dominating, price up over
 * two horizons but not in a vertical blow-off, creator not selling), size
 * small relative to the 10 SOL paper bankroll, and leave fast on a hard
 * stop, a take-profit, a trailing give-back, or a time exit. The contest
 * guardrail needs a round trip of at least 0.01 SOL on at least 20 coins,
 * so if the clock (measured in slots since the first batch) shows the bot
 * behind that pace, the entry filters loosen in steps and the stake shrinks
 * to near the guardrail minimum instead of forcing big late trades.
 */

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- sizing ---------------------------------------------------------------
const BASE_STAKE = 60_000_000; // 0.06 SOL on a normal qualifying signal
const STRONG_STAKE = 120_000_000; // 0.12 SOL when every filter is comfortably met
const PACE_STAKE = 22_000_000; // guardrail-pacing trades stay near the 0.01 SOL floor
const MIN_STAKE = 15_000_000; // never bother below this (fees eat it)
const MAX_CONCURRENT = 4; // harness allows 5 open positions; keep one spare
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1500;
const PANIC_SLIPPAGE_BPS = 3000;

// --- exits (ratios to entry price) -----------------------------------------
const TAKE_PROFIT = 1.08;
const STOP_LOSS = 0.94;
const TRAIL_ARM = 1.04; // trailing exit arms once up 4%
const TRAIL_GIVEBACK = 0.97; // ...and fires on a 3% fall from the peak
const MAX_HOLD_SLOTS = 450; // ~3 minutes at 0.4s slots
const STALL_SLOTS = 240; // no progress by here + weak tape -> leave

// --- entry filters -----------------------------------------------------------
const MIN_REAL_RESERVE = 8 * SOL; // curve must already hold real SOL demand
const MAX_REAL_RESERVE = 62 * SOL; // late-curve coins are exit liquidity, skip
const MIN_TRADES = 70;
const MIN_BUYERS = 30; // distinct buyers in the lookback window
const LOOKBACK_SLOTS = 900;
const SHORT_SLOTS = 180;
const MIN_BUY_SHARE = 0.78; // buy SOL / all SOL in lookback
const MIN_NET_BUY = 4_000_000_000; // 4 SOL net buying in lookback
const MAX_SINGLE_BUYER_SHARE = 0.22; // one wallet dominating = bundle/wash risk
const MIN_RISE = 1.6; // price vs lookback start
const MAX_RISE = 2.4; // beyond this it is a blow-off, not a trend
const MIN_SHORT_RISE = 1.06;
const MAX_SHORT_RISE = 1.5;

// --- pacing toward the 20-coin guardrail -------------------------------------
const TARGET_COINS = 24; // aim past 20 so a few failed fills still clear it
const PACE_SOFT_SLOT = 14_000; // behind pace after this: loosen a little
const PACE_HARD_SLOT = 30_000; // still behind: small, looser trades only
const PACE_DESPERATE_SLOT = 45_000; // ~5h in: guardrail first, tiny stakes
const LOSS_BRAKE = 350_000_000; // down 0.35 SOL: halve stakes
const LOSS_STOP = 700_000_000; // down 0.70 SOL: only pacing trades

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  creator: string | null;
  creatorSold: boolean;
  trades: TapePrint[];
  lastSlot: number;
  complete: boolean;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  buyLamports: number;
}

const coins = new Map<string, Coin>();
const entered = new Set<string>(); // mints ever bought (one shot per coin)
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const positionMeta = new Map<string, PositionMeta>();
const roundTrips = new Set<string>(); // filled buy >= 0.01 SOL and a filled sell
let firstSlot: number | null = null;
let capital = 10 * SOL;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

interface WindowStats {
  count: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  biggestShare: number;
  firstPrice: number | null;
}

function windowStats(coin: Coin, nowSlot: number, span: number): WindowStats {
  const cutoff = nowSlot - span;
  let buySol = 0;
  let sellSol = 0;
  let count = 0;
  let firstPrice: number | null = null;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, number>();
  for (const t of coin.trades) {
    if (t.slot < cutoff) continue;
    count += 1;
    if (firstPrice === null) firstPrice = t.price;
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  return {
    count,
    buySol,
    sellSol,
    buyers: buyers.size,
    biggestShare: buySol > 0 ? biggest / buySol : 1,
    firstPrice,
  };
}

/** Fold this batch's events and fills into the bot's own bookkeeping. */
function ingest(state: BotState, batch: Batch): void {
  if (firstSlot === null) {
    firstSlot = batch.slot;
    capital = Number(state.hello.capital.lamports);
  }
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      pendingBuy.delete(fill.mint);
      if (fill.status === 'filled') {
        const meta = positionMeta.get(fill.mint) ?? {
          entrySlot: batch.slot,
          peakRatio: 1,
          buyLamports: 0,
        };
        meta.buyLamports += Number(fill.quote_lamports);
        positionMeta.set(fill.mint, meta);
      }
    } else {
      pendingSell.delete(fill.mint);
      if (fill.status === 'filled') {
        const meta = positionMeta.get(fill.mint);
        if (meta && meta.buyLamports >= SOL / 100) roundTrips.add(fill.mint);
        if (!state.positions.has(fill.mint)) positionMeta.delete(fill.mint);
      }
    }
  }
  for (const event of batch.events) {
    let coin = coins.get(event.mint);
    if (!coin) {
      coin = {
        mint: event.mint,
        creator: null,
        creatorSold: false,
        trades: [],
        lastSlot: event.slot,
        complete: false,
      };
      coins.set(event.mint, coin);
    }
    coin.lastSlot = event.slot;
    if (event.event === 'CreateEvent') {
      coin.creator = event.creator || event.user;
    } else if (event.event === 'CompleteEvent') {
      coin.complete = true;
    } else {
      const vt = Number(event.virtual_token_reserves);
      const price = vt > 0 ? Number(event.virtual_quote_reserves) / vt : 0;
      coin.trades.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol: Number(event.sol_amount),
        user: event.user,
        price,
      });
      if (coin.creator === null) coin.creator = event.creator;
      if (!event.is_buy && event.user === coin.creator) coin.creatorSold = true;
      // Keep a little more than the lookback; drop the rest.
      const horizon = event.slot - LOOKBACK_SLOTS - 300;
      let drop = 0;
      while (drop < coin.trades.length && coin.trades[drop].slot < horizon) drop += 1;
      if (drop > 0) coin.trades.splice(0, drop);
    }
  }
}

/** Cash plus positions marked at curve price, net of a rough exit fee. */
function equityEstimate(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    total += Number(holding.token_amount) * priceOf(state, mint) * 0.985;
  }
  return total;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const now = batch.slot;
  for (const mint of [...state.positions.keys()].sort()) {
    if (pendingSell.has(mint)) continue;
    const holding = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    const price = priceOf(state, mint);
    if (price <= 0 || holding.token_amount <= 0n) continue;
    const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
    const ratio = entryPrice > 0 ? price / entryPrice : 1;
    const meta = positionMeta.get(mint) ?? {
      entrySlot: now,
      peakRatio: ratio,
      buyLamports: Number(holding.cost_lamports),
    };
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    positionMeta.set(mint, meta);
    const held = now - meta.entrySlot;
    let reason: string | null = null;
    if (curve?.complete) reason = 'complete';
    else if (ratio >= TAKE_PROFIT) reason = 'take-profit';
    else if (ratio <= STOP_LOSS) reason = 'stop-loss';
    else if (meta.peakRatio >= TRAIL_ARM && ratio <= meta.peakRatio * TRAIL_GIVEBACK) {
      reason = 'trailing';
    } else if (held >= MAX_HOLD_SLOTS) reason = 'time';
    else if (held >= STALL_SLOTS && ratio < 1.03) {
      const coin = coins.get(mint);
      if (coin) {
        const recent = windowStats(coin, now, SHORT_SLOTS);
        if (recent.buySol + recent.sellSol === 0 || recent.sellSol > recent.buySol) {
          reason = 'stall';
        }
      }
    }
    if (reason === null) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps:
        reason === 'stop-loss' || reason === 'complete' ? PANIC_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
    });
    pendingSell.add(mint);
  }
  return orders;
}

/**
 * Return {score, strong} if the coin passes entry filters, else null.
 * `loosen` is 0 (strict), 1 (behind pace), 2 (hard pacing) or 3 (final-hour
 * desperation): each step trades a little signal quality for guardrail
 * progress, and only the last step drops to near-any active coin.
 */
const LOOSEN_TABLE = [
  // minReal, minTrades, minBuyers, minShare, minNet, maxBiggest, minRise
  { real: MIN_REAL_RESERVE, trades: MIN_TRADES, buyers: MIN_BUYERS, share: MIN_BUY_SHARE, net: MIN_NET_BUY, biggest: MAX_SINGLE_BUYER_SHARE, rise: MIN_RISE },
  { real: 5 * SOL, trades: 45, buyers: 20, share: 0.72, net: 2_500_000_000, biggest: 0.28, rise: 1.4 },
  { real: 3 * SOL, trades: 28, buyers: 13, share: 0.65, net: 1_200_000_000, biggest: 0.36, rise: 1.2 },
  { real: SOL, trades: 10, buyers: 6, share: 0.52, net: SOL / 5, biggest: 0.5, rise: 1.02 },
];

function scoreCandidate(
  state: BotState,
  coin: Coin,
  now: number,
  loosen: number,
): { score: number; strong: boolean } | null {
  const curve = state.curves.get(coin.mint);
  if (!curve || curve.complete || coin.complete || coin.creatorSold) return null;
  const gate = LOOSEN_TABLE[loosen];
  const real = Number(curve.real_quote_reserves);
  if (real < gate.real || real > MAX_REAL_RESERVE) return null;
  const stats = windowStats(coin, now, LOOKBACK_SLOTS);
  const short = windowStats(coin, now, SHORT_SLOTS);
  if (stats.count < gate.trades || stats.buyers < gate.buyers) return null;
  const tape = stats.buySol + stats.sellSol;
  if (tape <= 0) return null;
  const buyShare = stats.buySol / tape;
  const netBuy = stats.buySol - stats.sellSol;
  if (buyShare < gate.share || netBuy < gate.net) return null;
  if (stats.biggestShare > gate.biggest) return null;
  const price = priceOf(state, coin.mint);
  if (price <= 0 || !stats.firstPrice || !short.firstPrice) return null;
  const rise = price / stats.firstPrice;
  const shortRise = price / short.firstPrice;
  if (rise < gate.rise || rise > MAX_RISE) return null;
  if (shortRise < MIN_SHORT_RISE - 0.02 * loosen || shortRise > MAX_SHORT_RISE) return null;
  // A fresh dump in the short window vetoes an otherwise pretty chart.
  const shortTape = short.buySol + short.sellSol;
  if (shortTape > 0 && short.sellSol / shortTape > 0.45 + 0.05 * loosen) return null;
  const score =
    buyShare * 2 +
    Math.min(rise, 2.5) +
    Math.min(stats.buyers, 40) / 40 +
    Math.min(netBuy / SOL, 6) / 6 -
    stats.biggestShare;
  const strong =
    buyShare >= 0.82 && stats.buyers >= 36 && rise >= 1.8 && stats.biggestShare <= 0.18;
  return { score, strong };
}

function entryOrders(
  state: BotState,
  batch: Batch,
  slotsFree: number,
  orderRoom: number,
): OrderInput[] {
  const now = batch.slot;
  const elapsed = now - (firstSlot ?? now);
  const doneCoins = new Set([...roundTrips, ...state.positions.keys(), ...pendingBuy]).size;
  const behind = doneCoins < TARGET_COINS;
  let loosen = 0;
  if (behind && elapsed >= PACE_DESPERATE_SLOT) loosen = 3;
  else if (behind && elapsed >= PACE_HARD_SLOT) loosen = 2;
  else if (behind && elapsed >= PACE_SOFT_SLOT && doneCoins < 12) loosen = 1;
  const equity = equityEstimate(state);
  const loss = capital - equity;
  if (loss >= LOSS_STOP && loosen === 0) return [];
  // Coins that traded in this batch are the only ones with fresh signal.
  const fresh: { score: number; mint: string; strong: boolean }[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    const mint = event.mint;
    if (event.event !== 'TradeEvent' || seen.has(mint)) continue;
    seen.add(mint);
    if (entered.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
    const coin = coins.get(mint);
    if (!coin) continue;
    const verdict = scoreCandidate(state, coin, now, loosen);
    if (verdict) fresh.push({ score: verdict.score, mint, strong: verdict.strong });
  }
  fresh.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  let free = Number(state.freeCashLamports());
  const tx = Number(state.txFeeLamports());
  for (const cand of fresh) {
    if (slotsFree <= 0 || orders.length >= orderRoom) break;
    const cap = Number(state.maxBuyLamports(cand.mint));
    let stake = loosen >= 2 ? PACE_STAKE : cand.strong ? STRONG_STAKE : BASE_STAKE;
    if (loss >= LOSS_BRAKE) stake = Math.floor(stake / 2);
    if (equity > capital + 300_000_000) stake = Math.floor((stake * 2) / 3); // protect a good day
    const amount = Math.min(stake, Math.floor((cap * 9) / 10));
    if (amount < MIN_STAKE || free < amount + tx) continue;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    entered.add(cand.mint);
    pendingBuy.add(cand.mint);
    free -= amount + tx;
    slotsFree -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    ingest(state, batch);
    // Forget dead coins so a 6-hour tape cannot grow memory without bound.
    if (batch.seq % 2000 === 1999) {
      const cutoff = batch.slot - 4000;
      for (const [mint, coin] of coins) {
        if (coin.lastSlot < cutoff && !state.positions.has(mint)) coins.delete(mint);
      }
    }
    const orders = exitOrders(state, batch);
    const caps = state.hello.caps;
    const room = caps.max_orders_per_batch - orders.length;
    const slotsFree = Math.min(MAX_CONCURRENT, caps.max_open_positions) - state.committedPositionCount();
    // A sell sent this batch still occupies its slot until it fills, so new
    // buys only use slots that are genuinely free right now.
    if (room > 0 && slotsFree > 0) orders.push(...entryOrders(state, batch, slotsFree, room));
    return orders;
  },
});
