# Pump.fun 6h Replay — patient momentum, small stakes

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ukyo9k/pump-fun-6h-replay-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ukyo9k/pump-fun-6h-replay-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the make.fun bounty
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750):
a deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`), ranked by net PnL on a 6-hour forward replay.
Paper money only; no real funds are traded.

## Idea

Most pump.fun coins die, and every round trip pays roughly 1.25% in curve
fees each way plus a fixed transaction fee, so activity for its own sake
bleeds. This bot therefore sits in cash almost all the time and only buys
when several independent signs of real demand line up at once:

- the curve already holds at least 8 SOL of real reserves (but is not yet
  in late-curve exit-liquidity territory),
- at least 30 distinct buyers and 70 trades in the last ~900 slots, with
  buy volume at least 78% of the tape and at least 4 SOL net buying,
- no single wallet accounts for more than 22% of buy volume
  (bundle/wash-trade guard), and the creator has not sold,
- price is up 60%–140% over the lookback and still rising over the last
  ~180 slots, without a vertical blow-off or a fresh dump.

Local grading on the kit's dev window showed looser entries and slower
exits both bleed fees, so the shipped configuration is deliberately the
strict, fast end of what was tested.

## Risk controls

- Stakes are small: 0.06 SOL normally, 0.12 SOL on the strongest signals,
  against 10 SOL of paper capital; at most 4 concurrent positions.
- Exits are mechanical and fast: +8% take-profit, −6% stop-loss, a
  trailing exit once up 4% that fires on a 3% give-back from the peak, a
  ~3-minute time exit, and a stall exit when a position makes no progress
  on a weak tape. Momentum on these curves decays in minutes; holding
  for a multiple was the single most expensive thing tested locally.
- Portfolio brakes halve stakes after a 0.35 SOL drawdown, stop new
  strict entries after 0.70 SOL, and trim stakes once up 0.30 SOL to
  protect a good day instead of pressing it.
- The guardrail needs a round trip of at least 0.01 SOL on at least 20
  coins. If slot-based pacing shows the bot behind that target, filters
  loosen in steps (a final desperation step near hour five) and stakes
  shrink toward the guardrail minimum, so the minimum is met with the
  smallest, safest trades rather than forced late size.

## Layout

- `main.ts` — the bot (Node 22 TypeScript, zero dependencies).
- `vendor/makefun-bot.ts` — the make.fun replay protocol shim from the
  competition kit, vendored unchanged.

The bot is fully deterministic: no clock, no network, no randomness, no
environment reads. It answers every batch with one reply of orders and
keeps all state in memory.
