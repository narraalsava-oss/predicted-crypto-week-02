# predicted-crypto-week-02

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/narraalsava-oss/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/narraalsava-oss/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

**Arus Balik Crypto Desk** — a live crypto perp momentum bot racing on
[predicted.gg](https://predicted.gg) for the make.fun
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
bounty (seven-day window, eight UTC calendar-day splits, scored by annualized
MPPM at gamma = 10, so steady risk-adjusted days beat lottery swings).

## Strategy

- **Universe:** BTC, ETH and SOL perpetuals only
  (`BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`, long or short). No spot race orders, nothing
  outside crypto. The only spot order this repo ever places is the resting
  $1 bind limit in `node/bind.mjs`, which never fills.
- **Feed:** Hyperliquid public API (mids, 1h candles, funding) with a
  Coinbase Exchange spot proxy as fallback and cross-check. Data older than
  five minutes, or a price more than 3% from the median of the available
  sources, means no new orders for that coin that tick.
- **Signal:** magnitude-weighted momentum vote over 1h / 6h / 24h returns,
  each normalised by realised hourly volatility. A coin trades only when at
  least two of the three horizons agree on direction.
- **Sizing:** vol-target gross exposure of 80–200% of equity, scaled by
  signal strength and inverse realised volatility. Hard caps: gross 200%,
  per coin 60%, per order 20% of equity (sliced, under the venue's 25%).
  A 15% no-trade buffer suppresses churn; positions are only added to when
  they are in profit and the signal is strengthening (winner-adds, still
  inside the caps).
- **Brakes (the gamma = 10 part):** daily profit-lock at +$500 and a
  trailing lock (peak ≥ +$300, fall back to +$120) flatten and stop for the
  day; a −$400 daily drawdown guard does the same on the downside. Week
  PnL at or below −$800, or at or above +$1,200, halves gross. A per-coin
  stop (−1.2% versus average entry plus a momentum flip) exits that coin.
  Paying more than 0.01%/hour in funding halves that coin's target. Gross
  is capped at 50% over the thin 31 Dec – 1 Jan tape unless all three
  signals are unanimous, and everything is flattened by
  2027-01-04T20:54:00Z, an hour before the deadline.
- **Execution safety:** dry-run by default; live orders need an explicit
  `--live`/`LIVE=1`, a real key and the submitted commit's `RACE_COMMIT8`.
  Every order is tagged `mf1.<commit8>.<n>` with the counter reserved and
  persisted before sending, then polled to a terminal state and verified
  against server-side positions before it counts as filled.

## Run it

Node 22+, standard library only, nothing to install.

```bash
cd node
node bot.mjs --preflight   # feed / account / sizing / tag / lock checks, no orders
node bot.mjs --dry-run     # one simulated tick, prints planned orders, sends nothing

# Bind a fresh predicted.gg agent (writes ../PREDICTED.json):
PREDICTED_PRIVATE_PATH=/path/outside/repo/agent-private.json node bind.mjs

# Live tick (state lives outside the repo; see AGENT.md for the full runbook):
PREDICTED_PRIVATE_PATH=/path/outside/repo/agent-private.json \
BOT_STATE_PATH=/path/outside/repo/bot-state.json \
RACE_COMMIT8=<first 8 hex of the submitted commit> \
LIVE=1 ONCE=1 node bot.mjs
```

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` from
`/bot` to `/output` (offline, deterministic); the live bot runs on the
entrant's own infrastructure against `https://api.predicted.gg`. Secrets
are read from the environment or a private file outside the repo and are
never committed or printed.

## License

MIT — see [LICENSE](LICENSE).

<sub>Entered on [make.fun](https://make.fun/?ref=gfeqjfrp&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
