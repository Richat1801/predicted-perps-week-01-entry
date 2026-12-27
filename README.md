# Steady Tide — predicted-perps-week-01

[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/Richat1801/predicted-perps-week-01-entry/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/Richat1801/predicted-perps-week-01-entry/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

A live crypto perpetuals bot for the [predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
race on [make.fun](https://make.fun), trading BTC, ETH and SOL USD
perpetuals on predicted.gg for seven days.

## Why it trades the way it does

The score is annualized MPPM at gamma = 10 over UTC daily splits. At that
risk aversion, variance is expensive: a book with 1% daily volatility
needs roughly a 5% daily mean just to break even on the variance penalty,
and one liquidation scores the floor. So Steady Tide aims for a small,
steady excess return with a shallow drawdown instead of big swings:

- **Signal** — per coin, a volatility-normalised blend of EMA-gap trend
  and 6h/24h momentum on 15-minute bars, squashed into [-1, 1]. Long and
  short are symmetric.
- **Sizing** — volatility-targeted: target notional scales down as
  realised volatility rises. Per-coin cap 13% of equity, gross cap 32%,
  one order at most 9% of equity (the venue allows 25%). In practice the
  book runs unlevered.
- **Funding** — hourly funding is read with the prices; paying a rich
  funding rate trims the position that pays it.
- **Brakes** — past -1.1% inside a UTC day, targets halve; past -2.2%
  the bot flattens and sits out the day. A position that has cost 0.9%
  of equity on its own is cut.
- **Turnover** — a rebalance band keeps orders meaningful and infrequent.
- **Deadline** — exposure winds down linearly over the final hours so
  the book is flat before the window closes.

## Layout

- `main.py` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte for byte. No network, no secrets.
- `PREDICTED.json` — bind-by-receipt file tying the fresh predicted.gg
  agent to this entry (resting $1 BTC-USD limit order, signed receipt).
- `node/bind.mjs` — computes the deterministic bind nonce, places the
  resting bind order, writes `PREDICTED.json`.
- `node/bot.mjs` — the live bot. Prices/funding from Hyperliquid's
  public info API (predicted.gg serves account, positions and orders);
  every race order is tagged `mf1.<commit8>.<n>`; state (order counter,
  day anchor, entry marks) persists in a JSON file so restarts are safe.

## Running the live bot

```sh
cd node
CT_API_KEY=<agent api key> RACE_COMMIT8=<submitted commit, first 8 hex> \
BOT_STATE=/path/to/bot-state.json node bot.mjs
```

`SELFTEST=1 node bot.mjs` runs the offline signal/sizing checks.
Never commit API keys; the grading sandbox runs with no env secrets.
