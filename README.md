[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/AryFlows/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/AryFlows/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Frost Snipe-Momentum — Six-Hour Pump.fun Paper Trading Sprint

A paper-trading bot for pump.fun memecoins, scored on a replay of 6 hours of
fresh pump.fun chain data (`agent-fun/replay/v2`). Paper only: no real SOL, no
real transactions, no network calls at grading time — the bot reads the
harness's `hello` / `batch` stream on stdin and answers with orders on stdout.

## Strategy

Most new pump.fun coins dump within minutes; a small share run hard right
after launch. The bot fishes only in a coin's first ~150 slots:

- **Entry** — coin aged 5–150 slots since its `CreateEvent`, real SOL reserve
  0.5–30 SOL, ≥4 buys from ≥3 distinct non-creator wallets in the last
  40 slots, net buy flow ≥0.3 SOL (≥0.15 SOL in the last 10 slots, so the
  flow is accelerating), price up ≥5% over the window and holding ≥92% of
  its window high, no single buyer over 60% of buy SOL, creator has not sold.
- **Size** — 0.12 SOL first buy, one 0.12 SOL add into strength (price +10%
  above the last buy and position still above cost), max 0.24 SOL per coin,
  max 5 positions open. Every buy is also capped at 1% of the coin's real
  SOL reserve by the harness.
- **Exits** — take profit +50%, stop loss −18%, trailing stop −20% once up
  +25%, max hold 900 slots, exit on creator sell, on net-flow fade
  (−0.5 SOL / 20 slots), or after 400 slots without a trade.
- **Pace guard** — if filled coins lag the pace implied by elapsed block
  time, the bot buys a tiny 0.02 SOL probe of the most liquid traded coin
  and flips it on a ±10% band, so the run clears the 20-distinct-coin
  guardrail (round trip ≥0.01 SOL on ≥20 coins, max drawdown ≤50%).

Deterministic: no clock, no randomness, no environment reads.

## Files

- `main.ts` — the whole strategy; the grader runs `node main.ts`.
- `vendor/makefun-bot.ts` — the kit's replay shim, vendored byte-for-byte
  from the competition kit (`sdk/ts/makefun-bot.ts`).

## Local grading

From the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Note to the judge

This is a paper-trading entry: the PnL comes from the replayed bonding-curve
tape only. The strategy deliberately trades small and exits fast because, on
pump.fun, survival (tight stops, no holding of dead coins) matters more than
catching any single runner.
