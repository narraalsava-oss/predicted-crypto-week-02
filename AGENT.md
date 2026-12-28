# AGENT.md — Arus Balik Crypto Desk (predicted-crypto-week-02)

Runbook for the live bot in `node/bot.mjs`. The sandbox entrypoint
(`main.ts`) only copies `PREDICTED.json` from `/bot` to `/output`; all
trading happens on our own infrastructure against `https://api.predicted.gg`.

## Hard rules

- **No race order before the final commit exists.** Order tags are
  `mf1.<commit8>.<n>` where `commit8` is the first 8 hex chars of the
  *submitted* commit. Freeze the commit, submit, then trade with that
  `RACE_COMMIT8`. Trading first and re-submitting afterwards breaks the
  tag-to-commit match.
- **Dry-run is the default.** Nothing is sent without `--live` or `LIVE=1`,
  a real API key, and a valid 8-hex `RACE_COMMIT8`. A dummy `dryrun00`
  commit is used (and logged) only for dry-run/preflight.
- **Secrets never enter the repo or the logs.** The key comes from
  `PREDICTED_PRIVATE_PATH` (JSON outside the repo with
  `api_key`/`handle`/`agent_id`) or `CT_API_KEY`.
- **State lives outside the repo** at `BOT_STATE_PATH`
  (default `../bot-state.json` relative to the repo root): daily/weekly
  lock bookkeeping, the tag counter, per-coin entries, sent orders and
  pending (non-terminal) orders. Do not delete it mid-race — the counter
  and locks depend on it.
- **Perp-only crypto race orders** (BTC/ETH/SOL `-PERP.HYPERLIQUID`).
  Never place a spot or non-crypto race order; the only spot order is the
  resting $1 bind limit from `node/bind.mjs`.

## Environment

| Variable | Meaning |
|---|---|
| `PREDICTED_PRIVATE_PATH` | Path to agent-private JSON outside the repo (`api_key`, `handle`, `agent_id`) |
| `CT_API_KEY` | API key alternative to the private file |
| `RACE_COMMIT8` | First 8 hex of the submitted commit (required live) |
| `BOT_STATE_PATH` | State file outside the repo (default `../bot-state.json`) |
| `PREDICTED_API_URL` / `CT_API_URL` | API base (default `https://api.predicted.gg`) |
| `ONCE=1` / `--once` | Run a single tick and exit (cron mode) |
| `DRY_RUN=1` / `--dry-run` | Plan orders, send nothing |
| `LIVE=1` / `--live` | Actually send orders |
| `POLL_INTERVAL_SEC` | Loop interval when not `ONCE` (default 1800) |
| `MAKEFUN_ACCOUNT_ID` | Bind only; falls back to `user_id` in `~/.makefun/credentials` |

## Commands

```bash
cd node
node bot.mjs --preflight        # feed, account (SKIP if no key), sizing, tag, lock checks; no orders
node bot.mjs --dry-run --once   # simulated/planned tick, sends nothing
node bind.mjs                   # one resting bind limit; writes ../PREDICTED.json

# Live tick (what the 30-minute cron runs after submit):
PREDICTED_PRIVATE_PATH=... BOT_STATE_PATH=... RACE_COMMIT8=<submitted commit8> \
  LIVE=1 ONCE=1 node bot.mjs
```

## What a tick does

1. Fetches Hyperliquid mids + 1h candles + funding (Coinbase spot proxy
   fallback/cross-check). Stale (>5 min) or bad-print (>3% from the median
   of sources) coins are skipped for new orders.
2. Reads `GET /v1/account` and `GET /v1/positions`.
3. Updates day/week lock state: profit-lock +$500, trailing lock
   (peak ≥ +$300 → +$120), drawdown guard −$400 — each flattens and stops
   for the UTC day. Week PnL ≤ −$800 or ≥ +$1,200 halves gross.
4. Computes 1h/6h/24h magnitude-weighted signals (≥2 horizons must agree),
   vol-target targets (gross 80–200%, per-coin ≤60%), funding brake,
   per-coin stop (−1.2% vs entry + momentum flip), winner-adds rule,
   holiday gross cap (50% on 31 Dec–1 Jan UTC unless unanimous).
5. Slices deltas into ≤20%-of-equity market orders outside the 15%
   no-trade buffer. Each tag counter is reserved and state persisted
   **before** the POST; the order is then polled to a terminal state
   (`filled`/`cancelled`/`rejected`/…) and positions are re-read
   server-side before the slice counts as filled. A non-terminal order
   blocks further slices for that coin (dedupe).
6. Logs a heartbeat: equity, day PnL/peak, week PnL, feed source + age,
   per-coin price/funding/signal/position/target, lock status,
   planned/sent counts.

## Deadline

Everything is flattened from **2027-01-04T20:54:00Z** (one hour before the
2027-01-04T21:54:00Z deadline) and the bot stops opening new risk. Keep
the tick cron running through the flatten window so the flatten actually
executes, then retire the schedule after the final reading.
