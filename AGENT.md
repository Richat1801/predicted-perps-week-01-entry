# AGENT.md — predicted-perps-week-01 entry

- Sandbox entrypoint: `main.py` (Python 3.13, stdlib). It only copies
  `PREDICTED.json` to `/output/PREDICTED.json`, byte-identical, twice.
  No network, no env secrets in the sandbox.
- Live bot: `node/bot.mjs` (Node 22+, stdlib only), runs on the
  entrant's machine against https://api.predicted.gg with `CT_API_KEY`
  and `RACE_COMMIT8` in the environment. Never commit keys.
- Bind: `node/bind.mjs` writes `PREDICTED.json` from one resting
  BTC-USD limit buy (qty 0.0001, limit 1, gtc) carrying the deterministic
  `mf1:<40-char base32>` nonce. That order never fills.
- Race orders: crypto perpetuals only (`<BASE>-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`), each tagged `mf1.<commit8>.<n>` with a
  persisted monotonic counter. No spot orders besides the bind.
- Objective: MPPM(gamma = 10) over UTC daily splits. Low variance,
  shallow drawdown, never liquidated; flatten before
  2027-01-02T23:48:00Z.
- Agent profile: custom display name and avatar must stay set through
  the deadline (checked at intake).
