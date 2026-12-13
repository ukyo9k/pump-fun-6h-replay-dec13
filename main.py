"""Selective pump.fun paper-replay bot (agent-fun/replay/v2).

Protocol shape: the harness sends one hello line, then a batch per slot
group; this bot answers every batch with exactly one reply holding its
orders for that slot.  Strategy in one paragraph: sit in cash almost all
the time, buy only coins showing broad-based, still-rising demand on the
bonding curve (many distinct buyers, buy volume dominating, price up over
two horizons but not in a vertical blow-off, creator not selling), size
small relative to the 10 SOL paper bankroll, and leave fast on a hard
stop, a take-profit, a trailing give-back, or a time exit.  The contest
guardrail needs a round trip of at least 0.01 SOL on at least 20 coins,
so if the clock (measured in slots since the first batch) shows the bot
behind that pace, the entry filters loosen in steps and the stake shrinks
to near the guardrail minimum instead of forcing big late trades.
"""

import os
import sys
from collections import deque

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))

import makefun_bot  # noqa: E402

SOL = makefun_bot.LAMPORTS_PER_SOL

# --- sizing -------------------------------------------------------------
BASE_STAKE = 60_000_000          # 0.06 SOL on a normal qualifying signal
STRONG_STAKE = 120_000_000       # 0.12 SOL when every filter is comfortably met
PACE_STAKE = 22_000_000          # guardrail-pacing trades stay near the 0.01 SOL floor
MIN_STAKE = 15_000_000           # never bother below this (fees eat it)
MAX_CONCURRENT = 4               # harness allows 5 open positions; keep one spare
BUY_SLIPPAGE_BPS = 700
SELL_SLIPPAGE_BPS = 1500
PANIC_SLIPPAGE_BPS = 3000

# --- exits (ratios to entry price) --------------------------------------
TAKE_PROFIT = 1.24
STOP_LOSS = 0.86
TRAIL_ARM = 1.12                 # trailing exit arms once up 12%
TRAIL_GIVEBACK = 0.90            # ...and fires on a 10% fall from the peak
MAX_HOLD_SLOTS = 1500            # ~10 minutes at 0.4s slots
STALL_SLOTS = 600                # no progress by here + weak tape -> leave

# --- entry filters --------------------------------------------------------
MIN_REAL_RESERVE = 3 * SOL       # curve must already hold real SOL demand
MAX_REAL_RESERVE = 62 * SOL      # late-curve coins are exit liquidity, skip
MIN_TRADES = 28
MIN_BUYERS = 13                  # distinct buyers in the lookback window
LOOKBACK_SLOTS = 900
SHORT_SLOTS = 180
MIN_BUY_SHARE = 0.64             # buy SOL / all SOL in lookback
MIN_NET_BUY = 12 * SOL // 10     # 1.2 SOL net buying in lookback
MAX_SINGLE_BUYER_SHARE = 0.38    # one wallet dominating = bundle/wash risk
MIN_RISE = 1.22                  # price vs lookback start
MAX_RISE = 3.40                  # beyond this it is a blow-off, not a trend
MIN_SHORT_RISE = 1.03
MAX_SHORT_RISE = 1.85

# --- pacing toward the 20-coin guardrail ---------------------------------
TARGET_COINS = 24                # aim past 20 so a few failed fills still clear it
PACE_SOFT_SLOT = 14_000          # behind pace after this: loosen a little
PACE_HARD_SLOT = 30_000          # still behind: small, loose trades only
LOSS_BRAKE = 350_000_000         # down 0.35 SOL: halve stakes
LOSS_STOP = 700_000_000          # down 0.70 SOL: only pacing trades


class Coin:
    __slots__ = ("mint", "created_slot", "creator", "creator_sold", "trades",
                 "last_slot", "complete")

    def __init__(self, mint, slot):
        self.mint = mint
        self.created_slot = None
        self.creator = None
        self.creator_sold = False
        self.trades = deque()    # (slot, is_buy, sol_lamports, user, price)
        self.last_slot = slot
        self.complete = False


coins = {}
entered = set()                  # mints ever bought (one shot per coin)
pending_buy = set()
pending_sell = set()
position_meta = {}               # mint -> [entry_slot, peak_ratio, buy_lamports]
round_trips = set()              # mints with a filled buy >= 0.01 SOL and a filled sell
first_slot = None
capital = 10 * SOL


def price_of(curve):
    if curve is None or curve.virtual_token_reserves <= 0:
        return 0.0
    return curve.virtual_quote_reserves / curve.virtual_token_reserves


def window_stats(coin, now_slot, span):
    """Aggregate the coin's trades inside the last `span` slots."""
    cutoff = now_slot - span
    buy_sol = sell_sol = 0
    buyers = set()
    per_buyer = {}
    first_price = None
    last_price = None
    count = 0
    for slot, is_buy, sol, user, price in coin.trades:
        if slot < cutoff:
            continue
        count += 1
        if first_price is None:
            first_price = price
        last_price = price
        if is_buy:
            buy_sol += sol
            buyers.add(user)
            per_buyer[user] = per_buyer.get(user, 0) + sol
        else:
            sell_sol += sol
    biggest = max(per_buyer.values()) if per_buyer else 0
    return {
        "count": count,
        "buy_sol": buy_sol,
        "sell_sol": sell_sol,
        "buyers": len(buyers),
        "biggest_share": (biggest / buy_sol) if buy_sol else 1.0,
        "first_price": first_price,
        "last_price": last_price,
    }


def ingest(state, batch):
    """Fold this batch's events and fills into the bot's own bookkeeping."""
    global first_slot, capital
    if first_slot is None:
        first_slot = batch["slot"]
        capital = int(state.hello["capital"]["lamports"])
    for fill in batch["fills"]:
        mint = fill["mint"]
        if fill["side"] == "buy":
            pending_buy.discard(mint)
            if fill["status"] == "filled":
                meta = position_meta.setdefault(mint, [batch["slot"], 1.0, 0])
                meta[2] += int(fill["quote_lamports"])
        else:
            pending_sell.discard(mint)
            if fill["status"] == "filled":
                meta = position_meta.get(mint)
                if meta is not None and meta[2] >= SOL // 100:
                    round_trips.add(mint)
                if mint not in state.positions:
                    position_meta.pop(mint, None)
    for event in batch["events"]:
        mint = event["mint"]
        coin = coins.get(mint)
        if coin is None:
            coin = coins[mint] = Coin(mint, event["slot"])
        coin.last_slot = event["slot"]
        kind = event["event"]
        if kind == "CreateEvent":
            coin.created_slot = event["slot"]
            coin.creator = event.get("creator") or event.get("user")
        elif kind == "CompleteEvent":
            coin.complete = True
        elif kind == "TradeEvent":
            vt = int(event["virtual_token_reserves"])
            vq = int(event["virtual_quote_reserves"])
            price = (vq / vt) if vt > 0 else 0.0
            coin.trades.append((event["slot"], bool(event["is_buy"]),
                                int(event["sol_amount"]), event["user"], price))
            if coin.creator is None:
                coin.creator = event.get("creator")
            if not event["is_buy"] and event["user"] == coin.creator:
                coin.creator_sold = True
            # Keep a little more than the lookback; drop the rest.
            horizon = event["slot"] - LOOKBACK_SLOTS - 300
            while coin.trades and coin.trades[0][0] < horizon:
                coin.trades.popleft()


def equity_estimate(state):
    """Cash plus positions marked at curve price, net of a rough exit fee."""
    total = state.cash
    for mint, holding in state.positions.items():
        price = price_of(state.curves.get(mint))
        total += int(holding.token_amount * price * 0.985)
    return total


def exit_orders(state, batch):
    orders = []
    now = batch["slot"]
    for mint in sorted(state.positions):
        if mint in pending_sell:
            continue
        holding = state.positions[mint]
        curve = state.curves.get(mint)
        price = price_of(curve)
        if price <= 0 or holding.token_amount <= 0:
            continue
        entry_price = holding.cost_lamports / holding.token_amount
        ratio = price / entry_price if entry_price > 0 else 1.0
        meta = position_meta.setdefault(mint, [now, ratio, holding.cost_lamports])
        if ratio > meta[1]:
            meta[1] = ratio
        held = now - meta[0]
        reason = None
        if curve is not None and curve.complete:
            reason = "complete"
        elif ratio >= TAKE_PROFIT:
            reason = "take-profit"
        elif ratio <= STOP_LOSS:
            reason = "stop-loss"
        elif meta[1] >= TRAIL_ARM and ratio <= meta[1] * TRAIL_GIVEBACK:
            reason = "trailing"
        elif held >= MAX_HOLD_SLOTS:
            reason = "time"
        elif held >= STALL_SLOTS and ratio < 1.03:
            coin = coins.get(mint)
            if coin is not None:
                recent = window_stats(coin, now, SHORT_SLOTS)
                tape = recent["buy_sol"] + recent["sell_sol"]
                if tape == 0 or recent["sell_sol"] > recent["buy_sol"]:
                    reason = "stall"
        if reason is None:
            continue
        orders.append({
            "side": "sell",
            "mint": mint,
            "token_amount": holding.token_amount,
            "max_slippage_bps": PANIC_SLIPPAGE_BPS if reason in ("stop-loss", "complete")
                                else SELL_SLIPPAGE_BPS,
        })
        pending_sell.add(mint)
    return orders


def score_candidate(state, coin, now, loosen):
    """Return (score, strong) if the coin passes entry filters, else None.

    `loosen` is 0 (strict), 1 (behind pace) or 2 (hard pacing): each step
    trades a little signal quality for guardrail progress.
    """
    curve = state.curves.get(coin.mint)
    if curve is None or curve.complete or coin.complete or coin.creator_sold:
        return None
    real = curve.real_quote_reserves
    min_real = MIN_REAL_RESERVE if loosen == 0 else (2 * SOL if loosen == 1 else SOL)
    if real < min_real or real > MAX_REAL_RESERVE:
        return None
    stats = window_stats(coin, now, LOOKBACK_SLOTS)
    short = window_stats(coin, now, SHORT_SLOTS)
    min_trades = MIN_TRADES if loosen == 0 else (18 if loosen == 1 else 10)
    min_buyers = MIN_BUYERS if loosen == 0 else (9 if loosen == 1 else 6)
    if stats["count"] < min_trades or stats["buyers"] < min_buyers:
        return None
    tape = stats["buy_sol"] + stats["sell_sol"]
    if tape <= 0:
        return None
    buy_share = stats["buy_sol"] / tape
    net_buy = stats["buy_sol"] - stats["sell_sol"]
    min_share = MIN_BUY_SHARE if loosen == 0 else (0.58 if loosen == 1 else 0.52)
    min_net = MIN_NET_BUY if loosen == 0 else (SOL // 2 if loosen == 1 else SOL // 5)
    if buy_share < min_share or net_buy < min_net:
        return None
    if stats["biggest_share"] > MAX_SINGLE_BUYER_SHARE + 0.07 * loosen:
        return None
    price = price_of(curve)
    if price <= 0 or not stats["first_price"] or not short["first_price"]:
        return None
    rise = price / stats["first_price"]
    short_rise = price / short["first_price"]
    min_rise = MIN_RISE if loosen == 0 else (1.12 if loosen == 1 else 1.04)
    if rise < min_rise or rise > MAX_RISE:
        return None
    if short_rise < MIN_SHORT_RISE - 0.02 * loosen or short_rise > MAX_SHORT_RISE:
        return None
    # A fresh dump in the short window vetoes an otherwise pretty chart.
    short_tape = short["buy_sol"] + short["sell_sol"]
    if short_tape > 0 and short["sell_sol"] / short_tape > 0.45 + 0.05 * loosen:
        return None
    score = (buy_share * 2.0 + min(rise, 2.5) + min(stats["buyers"], 40) / 40.0
             + min(net_buy / SOL, 6.0) / 6.0 - stats["biggest_share"])
    strong = (buy_share >= 0.72 and stats["buyers"] >= 20 and rise >= 1.45
              and stats["biggest_share"] <= 0.25)
    return score, strong


def entry_orders(state, batch, slots_free, order_room):
    now = batch["slot"]
    elapsed = now - (first_slot if first_slot is not None else now)
    done_coins = len(round_trips | set(state.positions) | pending_buy)
    behind = done_coins < TARGET_COINS
    if behind and elapsed >= PACE_HARD_SLOT:
        loosen = 2
    elif behind and elapsed >= PACE_SOFT_SLOT and done_coins < 12:
        loosen = 1
    else:
        loosen = 0
    equity = equity_estimate(state)
    loss = capital - equity
    if loss >= LOSS_STOP and loosen == 0:
        return []
    # Coins that traded in this batch are the only ones with fresh signal.
    fresh = []
    seen = set()
    for event in batch["events"]:
        mint = event["mint"]
        if event["event"] != "TradeEvent" or mint in seen:
            continue
        seen.add(mint)
        if mint in entered or mint in state.positions or mint in pending_buy:
            continue
        coin = coins.get(mint)
        if coin is None:
            continue
        verdict = score_candidate(state, coin, now, loosen)
        if verdict is not None:
            fresh.append((verdict[0], mint, verdict[1]))
    fresh.sort(key=lambda item: (-item[0], item[1]))
    orders = []
    free = state.free_cash_lamports()
    tx = state.tx_fee_lamports()
    for _score, mint, strong in fresh:
        if slots_free <= 0 or len(orders) >= order_room:
            break
        cap = state.max_buy_lamports(mint)
        if loosen == 2:
            stake = PACE_STAKE
        elif strong:
            stake = STRONG_STAKE
        else:
            stake = BASE_STAKE
        if loss >= LOSS_BRAKE:
            stake //= 2
        if equity > capital + 300_000_000:
            stake = stake * 2 // 3        # protect a good day, do not press it
        amount = min(stake, cap * 9 // 10)
        if amount < MIN_STAKE or free < amount + tx:
            continue
        orders.append({"side": "buy", "mint": mint, "quote_lamports": amount,
                       "max_slippage_bps": BUY_SLIPPAGE_BPS})
        entered.add(mint)
        pending_buy.add(mint)
        free -= amount + tx
        slots_free -= 1
    return orders


def on_batch(state, batch):
    ingest(state, batch)
    # Forget dead coins so a 6-hour tape cannot grow memory without bound.
    if batch["seq"] % 2000 == 1999:
        cutoff = batch["slot"] - 4000
        for mint in [m for m, c in coins.items()
                     if c.last_slot < cutoff and m not in state.positions]:
            del coins[mint]
    orders = exit_orders(state, batch)
    caps = state.hello["caps"]
    room = caps["max_orders_per_batch"] - len(orders)
    committed = state.committed_position_count()
    slots_free = min(MAX_CONCURRENT, caps["max_open_positions"]) - committed
    # A sell sent this batch still occupies its slot until it fills, so new
    # buys only use slots that are genuinely free right now.
    if room > 0 and slots_free > 0:
        orders.extend(entry_orders(state, batch, slots_free, room))
    return orders


if __name__ == "__main__":
    makefun_bot.run(on_batch)
