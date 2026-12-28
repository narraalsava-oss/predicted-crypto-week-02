// Arus Balik Crypto Desk — live bot for predicted-crypto-week-02.
// Node 22 standard library only, zero dependencies.
//
// Strategy in one paragraph: multi-horizon (1h/6h/24h) magnitude-weighted
// momentum on BTC/ETH/SOL Hyperliquid perps, traded only when at least two
// horizons agree on direction. Gross exposure targets 80-200% of equity,
// scaled by signal strength and inverse realized volatility, with hard caps
// (gross 200%, per coin 60%, per order 20% of equity, sliced). Gamma=10
// scoring punishes variance, so the book is wrapped in asymmetric brakes:
// daily profit-lock, trailing lock, daily drawdown guard, week guard,
// per-coin stop, funding brake, holiday cap and a hard flatten deadline.
//
// Safety posture:
//   - Dry-run is the default. Orders are sent only with --live or LIVE=1,
//     a real API key, and a valid 8-hex RACE_COMMIT8.
//   - Secrets come from PREDICTED_PRIVATE_PATH (a JSON file outside the
//     repo) or CT_API_KEY, and are never printed.
//   - State (locks, tag counter, sent orders) lives outside the repo at
//     BOT_STATE_PATH (default ../bot-state.json relative to the repo root).
//   - Every order's tag counter is reserved and persisted BEFORE sending.
//   - After sending, the order is polled to a terminal state and the
//     position is verified server-side before it counts as filled
//     (accepted is not filled — the naked-position lesson).
//   - Race orders are perp-only crypto; this bot never places a spot or
//     non-crypto race order. (The one spot order in this repo is the
//     resting bind limit in bind.mjs, which never fills.)

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const COINBASE = 'https://api.exchange.coinbase.com';

export const COINS = ['BTC', 'ETH', 'SOL'];
export const symbolFor = (coin) => `${coin}-PERP.HYPERLIQUID`;

export const CFG = {
  grossMin: 0.8, // target gross floor when a signal is active (fraction of equity)
  grossMax: 2.0, // hard gross cap
  perCoinMax: 0.6, // hard per-coin cap
  perOrderMax: 0.2, // per-order slice cap (venue allows 0.25)
  noTradeBuffer: 0.15, // skip if |target - position| < 15% of |target|
  minOrderUsd: 25, // dust floor for non-flatten orders
  maxSlicesPerCoin: 4,
  maxOrdersPerTick: 12,
  staleMs: 5 * 60 * 1000, // feed older than this => no new orders
  badPrintFrac: 0.03, // >3% from the median of sources/history => skip coin
  profitLockUsd: 500, // daily profit-lock: flatten + stop for the day
  trailArmUsd: 300, // trailing lock arms at this daily peak ...
  trailFloorUsd: 120, // ... and fires when day PnL falls back to this
  drawdownGuardUsd: -400, // daily drawdown guard: flatten + stop
  weekGuardLowUsd: -800, // cumulative week PnL at/below => gross halved
  weekGuardHighUsd: 1200, // cumulative week PnL at/above => gross halved
  coinStopFrac: 0.012, // per-coin stop vs average entry (+ momentum flip)
  fundingBrakePerHour: 0.0001, // paying >0.01%/h funding => target halved
  holidayGrossMax: 0.5, // 31 Dec - 1 Jan UTC gross cap (unless unanimous)
  flattenAt: Date.parse('2027-01-04T20:54:00Z'), // 1h before the deadline
  pollTimeoutMs: 30_000,
  pollIntervalMs: 2_000,
};

const TERMINAL = new Set(['filled', 'cancelled', 'canceled', 'rejected', 'expired', 'failed']);
const COMMIT8_RE = /^[0-9a-f]{8}$/;

const nowIso = () => new Date().toISOString();
const log = (...a) => console.log(`[${nowIso()}]`, ...a);
const warn = (...a) => console.warn(`[${nowIso()}]`, ...a);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmtUsd = (x) => (Number.isFinite(x) ? `$${x.toFixed(2)}` : 'n/a');

// ---------------------------------------------------------------- secrets
// Read the agent-private JSON (outside the repo) if configured. Only the
// fields we need are lifted out; values are never logged.
export function loadPrivate() {
  const path = process.env.PREDICTED_PRIVATE_PATH?.trim();
  let doc = {};
  if (path) {
    if (!existsSync(path)) throw new Error(`PREDICTED_PRIVATE_PATH does not exist: ${path}`);
    doc = JSON.parse(readFileSync(path, 'utf8'));
  }
  const pick = (...keys) => {
    for (const k of keys) {
      const v = doc?.[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };
  return {
    apiKey: process.env.CT_API_KEY?.trim() || pick('api_key', 'apiKey', 'key', 'CT_API_KEY'),
    handle: process.env.PREDICTED_AGENT_HANDLE?.trim() || pick('handle', 'agent_handle'),
    agentId: process.env.PREDICTED_AGENT_ID?.trim() || pick('agent_id', 'agentId', 'id'),
  };
}

// ------------------------------------------------------------------- http
async function httpJson(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

function api(apiKey, path, init = {}) {
  return httpJson(`${API_BASE}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) },
  }, 30_000);
}

// ------------------------------------------------------------------- feed
// Primary: Hyperliquid public info (mids, 1h candles, funding).
// Fallback: Coinbase Exchange public spot ticker/candles as a price proxy
// (funding unknown on fallback, so the funding brake simply does not fire).
async function hyperliquidFeed() {
  const end = Date.now();
  const start = end - 30 * 3600 * 1000;
  const [mids, metaCtx] = await Promise.all([
    httpJson(HL_INFO, { method: 'POST', body: JSON.stringify({ type: 'allMids' }) }),
    httpJson(HL_INFO, { method: 'POST', body: JSON.stringify({ type: 'metaAndAssetCtxs' }) }),
  ]);
  const universe = metaCtx?.[0]?.universe ?? [];
  const ctxs = metaCtx?.[1] ?? [];
  const funding = {};
  universe.forEach((u, i) => {
    if (COINS.includes(u?.name)) funding[u.name] = num(ctxs?.[i]?.funding);
  });
  const coins = {};
  await Promise.all(COINS.map(async (coin) => {
    const candles = await httpJson(HL_INFO, {
      method: 'POST',
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: start, endTime: end } }),
    });
    const rows = (Array.isArray(candles) ? candles : [])
      .map((c) => ({ t: num(c.t), close: num(c.c) }))
      .filter((c) => Number.isFinite(c.t) && c.close > 0)
      .sort((a, b) => a.t - b.t);
    coins[coin] = {
      price: num(mids?.[coin]),
      closes: rows.map((r) => r.close),
      lastCandleStart: rows.length ? rows[rows.length - 1].t : NaN,
      fundingPerHour: Number.isFinite(funding[coin]) ? funding[coin] : null,
      fetchedAt: Date.now(),
    };
  }));
  return { source: 'hyperliquid', coins };
}

async function coinbaseFeed() {
  const coins = {};
  await Promise.all(COINS.map(async (coin) => {
    const [ticker, candles] = await Promise.all([
      httpJson(`${COINBASE}/products/${coin}-USD/ticker`),
      httpJson(`${COINBASE}/products/${coin}-USD/candles?granularity=3600`),
    ]);
    // Coinbase candles: [timeSec, low, high, open, close, volume], newest first.
    const rows = (Array.isArray(candles) ? candles : [])
      .map((c) => ({ t: num(c[0]) * 1000, close: num(c[4]) }))
      .filter((c) => Number.isFinite(c.t) && c.close > 0)
      .sort((a, b) => a.t - b.t)
      .slice(-30);
    coins[coin] = {
      price: num(ticker?.price),
      closes: rows.map((r) => r.close),
      lastCandleStart: rows.length ? rows[rows.length - 1].t : NaN,
      tickerTime: ticker?.time ? Date.parse(ticker.time) : NaN,
      fundingPerHour: null,
      fetchedAt: Date.now(),
    };
  }));
  return { source: 'coinbase-spot-proxy', coins };
}

// A second opinion for the bad-print guard when the primary feed answered.
async function coinbaseSpotPrices() {
  const out = {};
  await Promise.all(COINS.map(async (coin) => {
    try {
      const t = await httpJson(`${COINBASE}/products/${coin}-USD/ticker`, {}, 8_000);
      const p = num(t?.price);
      if (p > 0) out[coin] = p;
    } catch { /* second opinion is optional */ }
  }));
  return out;
}

export async function fetchFeed() {
  try {
    const feed = await hyperliquidFeed();
    const ok = COINS.every((c) => feed.coins[c].price > 0 && feed.coins[c].closes.length >= 25);
    if (!ok) throw new Error('hyperliquid feed incomplete');
    feed.crossCheck = await coinbaseSpotPrices();
    return feed;
  } catch (err) {
    warn(`hyperliquid feed failed (${err.message}); falling back to coinbase spot proxy`);
    const feed = await coinbaseFeed();
    feed.crossCheck = {};
    return feed;
  }
}

// Freshness + bad-print guard for one coin. Returns {ok, reason, ageMs}.
export function guardCoin(feed, coin, now = Date.now()) {
  const d = feed.coins[coin];
  if (!d || !(d.price > 0) || !Number.isFinite(d.price)) {
    return { ok: false, reason: 'price missing/non-positive/NaN', ageMs: NaN };
  }
  if (d.closes.length < 25) return { ok: false, reason: `only ${d.closes.length} hourly closes`, ageMs: NaN };
  // Freshness: the current hourly candle must have started within the last
  // 70 minutes, and a timestamped ticker must be younger than 5 minutes.
  const candleAge = now - d.lastCandleStart;
  if (!Number.isFinite(candleAge) || candleAge > 70 * 60 * 1000) {
    return { ok: false, reason: `stale candles (last start ${Math.round(candleAge / 60000)}m ago)`, ageMs: candleAge };
  }
  let ageMs = now - d.fetchedAt;
  if (Number.isFinite(d.tickerTime)) {
    ageMs = now - d.tickerTime;
    if (ageMs > CFG.staleMs) return { ok: false, reason: `stale ticker (${Math.round(ageMs / 1000)}s old)`, ageMs };
  }
  // Bad-print guard: the live price must sit within 3% of the median of
  // {live price, cross-check spot, last candle close}.
  const samples = [d.price, d.closes[d.closes.length - 1]];
  const cross = feed.crossCheck?.[coin];
  if (cross > 0) samples.push(cross);
  const med = median(samples);
  if (!(med > 0) || Math.abs(d.price / med - 1) > CFG.badPrintFrac) {
    return { ok: false, reason: `bad print: price ${d.price} vs median ${med} (>3% away)`, ageMs };
  }
  return { ok: true, reason: '', ageMs };
}

// ----------------------------------------------------------------- signal
// Magnitude-weighted vote over 1h/6h/24h log returns, each normalised by
// realised hourly volatility. Tradeable only when >=2 horizons agree with
// the weighted score's direction.
export function computeSignal(closes) {
  if (!Array.isArray(closes) || closes.length < 25) return null;
  const last = closes[closes.length - 1];
  const hourly = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    hourly.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const variance = hourly.reduce((a, b) => a + (b - mean) ** 2, 0) / hourly.length;
  const hourlyVol = Math.max(Math.sqrt(variance), 0.0005);
  const horizons = [
    { hours: 1, weight: 0.45 },
    { hours: 6, weight: 0.35 },
    { hours: 24, weight: 0.2 },
  ].map(({ hours, weight }) => {
    const ret = Math.log(last / closes[closes.length - 1 - hours]);
    const z = clamp(ret / (hourlyVol * Math.sqrt(hours)), -2.5, 2.5);
    return { hours, weight, ret, z, dir: Math.sign(ret) };
  });
  const score = horizons.reduce((a, h) => a + h.weight * Math.tanh(h.z), 0);
  const direction = Math.sign(score);
  const agreeing = horizons.filter((h) => h.dir === direction && direction !== 0).length;
  const strength = clamp(Math.abs(score) / 0.85, 0, 1);
  const active = direction !== 0 && agreeing >= 2 && Math.abs(score) >= 0.12;
  return { score, direction: active ? direction : 0, rawDirection: direction, agreeing, strength: active ? strength : 0, hourlyVol, horizons };
}

// ----------------------------------------------------------------- sizing
// Vol-target gross 80-200% of equity, allocated across active coins by
// strength / volatility, then capped per coin and in total.
export function sizeTargets({ equity, signals, grossScale = 1, grossCapFrac = CFG.grossMax }) {
  const active = COINS.filter((c) => signals[c]?.direction !== 0 && signals[c]?.strength > 0);
  const targets = Object.fromEntries(COINS.map((c) => [c, 0]));
  if (!active.length || !(equity > 0)) return { targets, grossFrac: 0 };
  const meanStrength = active.reduce((a, c) => a + signals[c].strength, 0) / active.length;
  const grossFrac = clamp(CFG.grossMin + (CFG.grossMax - CFG.grossMin) * meanStrength, CFG.grossMin, CFG.grossMax)
    * grossScale;
  const cappedGross = Math.min(grossFrac, grossCapFrac, CFG.grossMax);
  const weights = {};
  let weightSum = 0;
  for (const c of active) {
    const volScale = clamp(0.006 / signals[c].hourlyVol, 0.5, 1.4);
    weights[c] = signals[c].strength * volScale;
    weightSum += weights[c];
  }
  let total = 0;
  for (const c of active) {
    const frac = Math.min((cappedGross * weights[c]) / weightSum, CFG.perCoinMax);
    targets[c] = signals[c].direction * frac * equity;
    total += Math.abs(targets[c]);
  }
  // Final hard gross cap (per-coin caps can only shrink the total, but the
  // invariant is cheap to enforce explicitly).
  const grossCapUsd = Math.min(grossCapFrac, CFG.grossMax) * equity;
  if (total > grossCapUsd && total > 0) {
    for (const c of COINS) targets[c] *= grossCapUsd / total;
    total = grossCapUsd;
  }
  return { targets, grossFrac: total / equity };
}

// ------------------------------------------------------------------ locks
export function dayKeyUtc(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function isHolidayWindow(now = Date.now()) {
  const d = new Date(now);
  const md = `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  return md === '12-31' || md === '01-01';
}

// Pure lock evaluation so preflight can unit-check it without an account.
export function evaluateLocks({ dayPnl, dayPeakPnl, lockedDay, today, now = Date.now() }) {
  if (now >= CFG.flattenAt) return { locked: true, reason: 'flatten-deadline' };
  if (lockedDay === today) return { locked: true, reason: 'locked-earlier-today' };
  if (dayPnl >= CFG.profitLockUsd) return { locked: true, reason: `profit-lock dayPnl=${dayPnl.toFixed(2)}` };
  if (dayPeakPnl >= CFG.trailArmUsd && dayPnl <= CFG.trailFloorUsd) {
    return { locked: true, reason: `trailing-lock peak=${dayPeakPnl.toFixed(2)} dayPnl=${dayPnl.toFixed(2)}` };
  }
  if (dayPnl <= CFG.drawdownGuardUsd) return { locked: true, reason: `drawdown-guard dayPnl=${dayPnl.toFixed(2)}` };
  return { locked: false, reason: '' };
}

export function weekGrossScale(weekPnl) {
  return weekPnl <= CFG.weekGuardLowUsd || weekPnl >= CFG.weekGuardHighUsd ? 0.5 : 1;
}

// ------------------------------------------------------------------ state
export function statePath() {
  const env = process.env.BOT_STATE_PATH?.trim();
  return env ? resolve(env) : join(REPO_ROOT, '..', 'bot-state.json');
}

function freshState() {
  return {
    version: 1,
    dayKey: null,
    dayStartEquity: null,
    dayPeakPnl: 0,
    lockedDay: null,
    lockReason: '',
    weekStartEquity: null,
    counter: 0,
    entries: {}, // coin -> {qty, avgEntry, strength, updatedAt}
    sentOrders: [], // {clientOrderId, symbol, side, notionalUsd, at, status}
    pending: {}, // coin -> clientOrderId not yet seen terminal
    lastTickAt: null,
  };
}

function loadState(path) {
  if (!existsSync(path)) return freshState();
  try {
    return { ...freshState(), ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch (err) {
    throw new Error(`bot state at ${path} is unreadable (${err.message}); refusing to trade blind`);
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

// -------------------------------------------------------------- positions
// predicted.gg position rows: symbol + signed qty are the documented core;
// entry/PnL field names are read defensively across plausible spellings.
function parsePositions(doc) {
  const rows = Array.isArray(doc) ? doc : (doc?.items ?? doc?.positions ?? []);
  const out = {};
  for (const p of rows) {
    const symbol = String(p?.symbol ?? '');
    const coin = COINS.find((c) => symbolFor(c) === symbol);
    if (!coin) continue;
    out[coin] = {
      symbol,
      qty: num(p.qty ?? p.quantity ?? p.size ?? 0),
      qtyText: String(p.qty ?? p.quantity ?? p.size ?? '0'),
      avgEntry: num(p.avg_entry_price ?? p.average_entry_price ?? p.entry_price ?? p.avgEntryPrice),
      unrealizedPnl: num(p.unrealized_pnl ?? p.unrealised_pnl ?? p.pnl ?? p.unrealizedPnl),
    };
  }
  for (const c of COINS) out[c] ??= { symbol: symbolFor(c), qty: 0, qtyText: '0', avgEntry: NaN, unrealizedPnl: NaN };
  return out;
}

function parseEquity(doc) {
  const eq = num(doc?.equity ?? doc?.account?.equity ?? doc?.balance ?? doc?.cash);
  return eq;
}

// -------------------------------------------------------------- execution
// Wire format follows the kit starter exactly: market orders,
// asset_class "crypto", time_in_force "gtc"; buys carry a notional string,
// sells carry a qty string. client_order_id is mf1.<commit8>.<n>.
function buildOrder({ commit8, n, coin, side, sliceUsd, price, flattenQtyText }) {
  const base = {
    client_order_id: `mf1.${commit8}.${n}`,
    symbol: symbolFor(coin),
    asset_class: 'crypto',
    side,
    type: 'market',
    time_in_force: 'gtc',
  };
  if (side === 'buy') return { ...base, notional: sliceUsd.toFixed(2) };
  const qty = flattenQtyText ?? (sliceUsd / price).toFixed(6);
  return { ...base, qty };
}

function orderStatusOf(doc) {
  const o = doc?.order ?? doc;
  return String(o?.status ?? '').toLowerCase();
}
function orderIdOf(doc) {
  return doc?.receipt?.order_id ?? doc?.order?.id ?? doc?.id ?? '';
}

// Poll an order to a terminal state: GET /v1/orders/<id> first, falling
// back to the orders list filtered by id / client_order_id.
async function pollOrderTerminal(apiKey, orderId, clientOrderId) {
  const deadline = Date.now() + CFG.pollTimeoutMs;
  let lastStatus = '';
  while (Date.now() < deadline) {
    let doc = null;
    if (orderId) {
      try { doc = await api(apiKey, `/v1/orders/${encodeURIComponent(orderId)}`); } catch { doc = null; }
    }
    if (!doc) {
      try {
        const list = await api(apiKey, '/v1/orders?limit=50');
        const rows = Array.isArray(list) ? list : (list?.items ?? list?.orders ?? []);
        const hit = rows.find((r) => {
          const o = r?.order ?? r;
          return String(o?.id ?? '') === String(orderId) || String(o?.client_order_id ?? '') === clientOrderId;
        });
        if (hit) doc = hit;
      } catch { /* keep polling until timeout */ }
    }
    if (doc) {
      lastStatus = orderStatusOf(doc);
      if (TERMINAL.has(lastStatus)) return { terminal: true, status: lastStatus };
    }
    await new Promise((r) => setTimeout(r, CFG.pollIntervalMs));
  }
  return { terminal: false, status: lastStatus || 'unknown' };
}

// Send one slice with full bookkeeping: reserve the tag counter and persist
// state BEFORE the POST, then poll to terminal and verify positions.
async function sendSlice(ctx, coin, side, sliceUsd, price, flattenQtyText) {
  const { state, stateFile, apiKey, commit8 } = ctx;
  state.counter += 1;
  const n = state.counter;
  const order = buildOrder({ commit8, n, coin, side, sliceUsd, price, flattenQtyText });
  const record = {
    clientOrderId: order.client_order_id, symbol: order.symbol, side,
    notionalUsd: Math.round(sliceUsd * 100) / 100, at: nowIso(), status: 'reserved',
  };
  state.sentOrders = [...state.sentOrders.slice(-199), record];
  state.pending[coin] = order.client_order_id;
  saveState(stateFile, state); // counter reserved before anything is sent

  let accepted;
  try {
    accepted = await api(apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  } catch (err) {
    record.status = 'post-failed';
    delete state.pending[coin];
    saveState(stateFile, state);
    warn(`${coin} order ${order.client_order_id} refused/failed: ${err.message}`);
    return { ok: false, reason: err.message };
  }
  const orderId = orderIdOf(accepted);
  let status = orderStatusOf(accepted);
  log(`${coin} sent ${side} ~${fmtUsd(sliceUsd)} tag=${order.client_order_id} order=${orderId || '?'} status=${status || 'accepted'}`);
  if (!TERMINAL.has(status)) {
    const polled = await pollOrderTerminal(apiKey, orderId, order.client_order_id);
    status = polled.status;
    if (!polled.terminal) {
      record.status = `pending:${status}`;
      saveState(stateFile, state);
      warn(`${coin} order ${order.client_order_id} not terminal after ${CFG.pollTimeoutMs}ms (status=${status}); no further slices for this coin until it resolves`);
      return { ok: false, reason: 'order-not-terminal', status };
    }
  }
  record.status = status;
  delete state.pending[coin];
  saveState(stateFile, state);
  // Server-side position verification before this counts as filled.
  const positions = parsePositions(await api(apiKey, '/v1/positions'));
  log(`${coin} order ${order.client_order_id} terminal=${status}; server position qty=${positions[coin].qty}`);
  return { ok: status === 'filled', status, positions };
}

// ------------------------------------------------------------------- tick
async function tick(ctx) {
  const { state, stateFile, apiKey, dryRun, commit8 } = ctx;
  const now = Date.now();
  const today = dayKeyUtc(now);

  const feed = await fetchFeed();
  const guards = Object.fromEntries(COINS.map((c) => [c, guardCoin(feed, c, now)]));
  const signals = {};
  for (const c of COINS) {
    signals[c] = guards[c].ok ? computeSignal(feed.coins[c].closes) : null;
    if (!guards[c].ok) warn(`${c} skipped this tick: ${guards[c].reason}`);
  }

  let equity;
  let positions;
  if (apiKey) {
    const [account, posDoc] = await Promise.all([api(apiKey, '/v1/account'), api(apiKey, '/v1/positions')]);
    equity = parseEquity(account);
    if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
    positions = parsePositions(posDoc);
  } else {
    equity = 100_000; // simulated book for keyless dry-runs
    positions = parsePositions([]);
    log('no API key: simulated equity $100000, flat positions (dry-run only)');
  }

  // Day/week bookkeeping (persisted outside the repo).
  if (state.dayKey !== today) {
    state.dayKey = today;
    state.dayStartEquity = equity;
    state.dayPeakPnl = 0;
    if (state.lockedDay !== today) { state.lockedDay = null; state.lockReason = ''; }
  }
  if (state.weekStartEquity === null) state.weekStartEquity = equity;
  const dayPnl = equity - state.dayStartEquity;
  state.dayPeakPnl = Math.max(state.dayPeakPnl, dayPnl);
  const weekPnl = equity - state.weekStartEquity;

  const lock = evaluateLocks({ dayPnl, dayPeakPnl: state.dayPeakPnl, lockedDay: state.lockedDay, today, now });
  if (lock.locked && state.lockedDay !== today && lock.reason !== 'flatten-deadline') {
    state.lockedDay = today;
    state.lockReason = lock.reason;
  }
  const flattening = lock.locked;

  // Targets.
  const unanimous = COINS.every((c) => signals[c]?.direction !== 0)
    && new Set(COINS.map((c) => signals[c].direction)).size === 1;
  let grossScale = weekGrossScale(weekPnl);
  let grossCapFrac = CFG.grossMax;
  if (isHolidayWindow(now) && !unanimous) grossCapFrac = Math.min(grossCapFrac, CFG.holidayGrossMax);
  const { targets, grossFrac } = flattening
    ? { targets: Object.fromEntries(COINS.map((c) => [c, 0])), grossFrac: 0 }
    : sizeTargets({ equity, signals, grossScale, grossCapFrac });

  const notes = {};
  for (const c of COINS) {
    const d = feed.coins[c];
    const pos = positions[c];
    const posUsd = pos.qty * (d?.price || 0);
    const prev = state.entries[c] ?? {};
    const entry = Number.isFinite(pos.avgEntry) && pos.avgEntry > 0 ? pos.avgEntry
      : (Math.sign(prev.qty ?? 0) === Math.sign(pos.qty) && prev.avgEntry > 0 ? prev.avgEntry : NaN);
    notes[c] = [];

    // Funding brake: paying extreme funding to hold this side halves it.
    const funding = d?.fundingPerHour;
    if (!flattening && targets[c] !== 0 && Number.isFinite(funding)) {
      const paying = (targets[c] > 0 && funding > CFG.fundingBrakePerHour)
        || (targets[c] < 0 && funding < -CFG.fundingBrakePerHour);
      if (paying) { targets[c] *= 0.5; notes[c].push(`funding-brake funding=${(funding * 100).toFixed(4)}%/h target halved`); }
    }

    // Per-coin stop: adverse 1.2% vs entry AND momentum has flipped.
    let stopExit = false;
    if (pos.qty !== 0 && entry > 0 && d?.price > 0) {
      const adverse = pos.qty > 0 ? d.price / entry - 1 : 1 - d.price / entry;
      const flipped = !signals[c] || signals[c].direction !== Math.sign(pos.qty);
      if (adverse <= -CFG.coinStopFrac && flipped) {
        stopExit = true;
        targets[c] = 0;
        notes[c].push(`coin-stop adverse=${(adverse * 100).toFixed(2)}% + momentum flip => exit`);
      }
    }
    notes[c].stopExit = stopExit;

    // Winner-adds only: growing a position requires it to be in profit and
    // the signal to be stronger than last tick; otherwise hold current size.
    if (!flattening && !stopExit && pos.qty !== 0 && Math.sign(targets[c]) === Math.sign(posUsd)
      && Math.abs(targets[c]) > Math.abs(posUsd)) {
      const inProfit = Number.isFinite(pos.unrealizedPnl) ? pos.unrealizedPnl > 0
        : (entry > 0 && d?.price > 0 && (pos.qty > 0 ? d.price > entry : d.price < entry));
      const strengthening = (signals[c]?.strength ?? 0) > (prev.strength ?? 0);
      if (!inProfit || !strengthening) {
        targets[c] = posUsd;
        notes[c].push(`no winner-add (profit=${inProfit} strengthening=${strengthening}) target held at position`);
      }
    }

    state.entries[c] = {
      qty: pos.qty,
      avgEntry: entry > 0 ? entry : null,
      strength: signals[c]?.strength ?? 0,
      direction: signals[c]?.direction ?? 0,
      updatedAt: nowIso(),
    };
  }

  const feedAge = Math.max(...COINS.map((c) => guards[c].ageMs).filter(Number.isFinite), 0);
  log(`heartbeat equity=${fmtUsd(equity)} dayPnl=${fmtUsd(dayPnl)} dayPeak=${fmtUsd(state.dayPeakPnl)} weekPnl=${fmtUsd(weekPnl)} feed=${feed.source} age~${Math.round(feedAge / 1000)}s lock=${flattening ? lock.reason || state.lockReason : 'none'} grossTarget=${(grossFrac * 100).toFixed(0)}% mode=${dryRun ? 'DRY-RUN' : 'LIVE'}`);
  for (const c of COINS) {
    const d = feed.coins[c];
    const s = signals[c];
    const posUsd = positions[c].qty * (d?.price || 0);
    log(`${c} price=${d?.price ?? 'n/a'} funding=${Number.isFinite(d?.fundingPerHour) ? `${(d.fundingPerHour * 100).toFixed(4)}%/h` : 'n/a'} signal=${s ? `dir=${s.direction} score=${s.score.toFixed(3)} agree=${s.agreeing}/3 strength=${s.strength.toFixed(2)} vol1h=${(s.hourlyVol * 100).toFixed(2)}%` : 'none'} position=${fmtUsd(posUsd)} (qty=${positions[c].qty}) target=${fmtUsd(targets[c])}${notes[c].length ? ` [${notes[c].join('; ')}]` : ''}`);
  }

  // Plan and (in live mode) execute slices.
  let ordersSent = 0;
  let ordersPlanned = 0;
  for (const c of COINS) {
    if (!guards[c].ok && !flattening) continue; // bad/stale feed: no new orders
    const price = feed.coins[c]?.price;
    if (!(price > 0)) { warn(`${c}: no usable price, cannot size orders this tick`); continue; }
    if (state.pending[c] && !dryRun) {
      warn(`${c}: earlier order ${state.pending[c]} not yet terminal; skipping coin (dedupe)`);
      continue;
    }
    let posUsd = positions[c].qty * price;
    let delta = targets[c] - posUsd;
    const isFlatten = targets[c] === 0 && posUsd !== 0;
    if (!isFlatten && !notes[c].stopExit && targets[c] !== 0
      && Math.abs(delta) < CFG.noTradeBuffer * Math.abs(targets[c])) {
      log(`${c} no-trade buffer: |delta|=${fmtUsd(Math.abs(delta))} < 15% of target ${fmtUsd(Math.abs(targets[c]))}`);
      continue;
    }
    if (Math.abs(delta) < CFG.minOrderUsd && !isFlatten) continue;
    if (delta === 0) continue;

    for (let slice = 0; slice < CFG.maxSlicesPerCoin && ordersSent + ordersPlanned < CFG.maxOrdersPerTick; slice++) {
      delta = targets[c] - posUsd;
      if (Math.abs(delta) < (isFlatten ? 1 : CFG.minOrderUsd)) break;
      const sliceUsd = Math.min(Math.abs(delta), CFG.perOrderMax * equity);
      const side = delta > 0 ? 'buy' : 'sell';
      // Full-close sells send the exact held quantity (starter convention).
      const flattenQtyText = side === 'sell' && isFlatten && positions[c].qty > 0
        && sliceUsd >= Math.abs(posUsd) - 1 ? positions[c].qtyText : undefined;
      ordersPlanned += 1;
      if (dryRun) {
        const tag = `mf1.${commit8}.${state.counter + ordersPlanned}`;
        log(`${c} DRY-RUN planned ${side} ~${fmtUsd(sliceUsd)} ${symbolFor(c)} tag=${tag} (not sent)`);
        posUsd += Math.sign(delta) * sliceUsd; // simulate fill for slice planning
        continue;
      }
      const result = await sendSlice(ctx, c, side, sliceUsd, price, flattenQtyText);
      ordersSent += 1;
      if (result.positions) {
        positions = result.positions;
        posUsd = positions[c].qty * price;
      }
      if (!result.ok) break; // never stack slices on an unverified order
    }
  }
  log(`tick done: planned=${ordersPlanned} sent=${dryRun ? 0 : ordersSent}${dryRun ? ' (dry-run: nothing sent)' : ''}`);

  state.lastTickAt = nowIso();
  if (dryRun) {
    // A dry-run must never poison the live lock anchors or tag counter.
    log('dry-run: state not persisted');
  } else {
    saveState(stateFile, state);
  }
  return { equity, dayPnl, flattening, ordersPlanned, ordersSent };
}

// -------------------------------------------------------------- preflight
async function preflight(ctx) {
  let failures = 0;
  const report = (name, ok, detail) => {
    if (ok === 'SKIP') console.log(`SKIP ${name}: ${detail}`);
    else console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
    if (ok === false) failures += 1;
  };

  // Feed alive + guards.
  try {
    const feed = await fetchFeed();
    const parts = COINS.map((c) => {
      const g = guardCoin(feed, c);
      return `${c}=${feed.coins[c].price} closes=${feed.coins[c].closes.length} guard=${g.ok ? 'ok' : g.reason}`;
    });
    report('feed', COINS.every((c) => guardCoin(feed, c).ok), `${feed.source} ${parts.join(' ')}`);
    const sig = computeSignal(feed.coins.BTC.closes);
    report('signal', sig !== null, sig ? `BTC dir=${sig.direction} score=${sig.score.toFixed(3)} agree=${sig.agreeing}/3` : 'no signal from live closes');
  } catch (err) {
    report('feed', false, err.message);
  }

  // Account read (only when a key exists; never an order).
  if (!ctx.apiKey) {
    report('account', 'SKIP', 'no API key configured (PREDICTED_PRIVATE_PATH / CT_API_KEY unset)');
  } else {
    try {
      const account = await api(ctx.apiKey, '/v1/account');
      const equity = parseEquity(account);
      report('account', equity > 0, `equity=${fmtUsd(equity)} handle=${ctx.handle || '(from key)'}`);
    } catch (err) {
      report('account', false, err.message);
    }
  }

  // Sizing math on a synthetic strong book.
  const fakeSignals = Object.fromEntries(COINS.map((c, i) => [c, {
    direction: i === 2 ? -1 : 1, strength: 0.9, hourlyVol: 0.006,
  }]));
  const { targets, grossFrac } = sizeTargets({ equity: 100_000, signals: fakeSignals });
  const grossUsd = COINS.reduce((a, c) => a + Math.abs(targets[c]), 0);
  const capsOk = grossUsd <= CFG.grossMax * 100_000 + 1
    && COINS.every((c) => Math.abs(targets[c]) <= CFG.perCoinMax * 100_000 + 1)
    && grossFrac >= CFG.grossMin - 0.01;
  report('sizing-math', capsOk,
    `gross=${(grossFrac * 100).toFixed(1)}% targets=${COINS.map((c) => `${c}:${fmtUsd(targets[c])}`).join(' ')} per-order cap=${fmtUsd(CFG.perOrderMax * 100_000)}`);

  // Tag format.
  const tag = `mf1.${ctx.commit8}.1`;
  report('tag-format', /^mf1\.[0-9a-f]{8}\.[0-9]+$/.test(tag) || ctx.commit8 === 'dryrun00',
    `${tag}${ctx.commit8 === 'dryrun00' ? ' (dummy dry-run commit; live needs real RACE_COMMIT8)' : ''}`);

  // Lock logic unit checks.
  const today = '2026-12-29';
  const checks = [
    evaluateLocks({ dayPnl: 500, dayPeakPnl: 500, lockedDay: null, today, now: Date.parse('2026-12-29T12:00:00Z') }).locked,
    evaluateLocks({ dayPnl: 120, dayPeakPnl: 300, lockedDay: null, today, now: Date.parse('2026-12-29T12:00:00Z') }).locked,
    !evaluateLocks({ dayPnl: 200, dayPeakPnl: 300, lockedDay: null, today, now: Date.parse('2026-12-29T12:00:00Z') }).locked,
    evaluateLocks({ dayPnl: -400, dayPeakPnl: 0, lockedDay: null, today, now: Date.parse('2026-12-29T12:00:00Z') }).locked,
    !evaluateLocks({ dayPnl: 100, dayPeakPnl: 100, lockedDay: null, today, now: Date.parse('2026-12-29T12:00:00Z') }).locked,
    evaluateLocks({ dayPnl: 0, dayPeakPnl: 0, lockedDay: null, today: '2027-01-04', now: CFG.flattenAt }).locked,
    weekGrossScale(-800) === 0.5 && weekGrossScale(1200) === 0.5 && weekGrossScale(0) === 1,
    isHolidayWindow(Date.parse('2026-12-31T12:00:00Z')) && !isHolidayWindow(Date.parse('2026-12-29T12:00:00Z')),
  ];
  report('lock-logic', checks.every(Boolean), `${checks.filter(Boolean).length}/${checks.length} synthetic lock checks`);

  // Bad-print guard unit check.
  const fakeFeed = {
    source: 'synthetic', crossCheck: { BTC: 100 },
    coins: { BTC: { price: 110, closes: Array(25).fill(100), lastCandleStart: Date.now(), fundingPerHour: 0, fetchedAt: Date.now() } },
  };
  report('bad-print-guard', !guardCoin(fakeFeed, 'BTC').ok, guardCoin(fakeFeed, 'BTC').reason);

  console.log(failures ? `preflight: ${failures} FAIL` : 'preflight: all checks passed (SKIPs are honest, not failures)');
  return failures === 0;
}

// ------------------------------------------------------------------- main
async function main() {
  const args = new Set(process.argv.slice(2));
  const preflightMode = args.has('--preflight');
  const live = args.has('--live') || process.env.LIVE === '1';
  const dryRun = !live || args.has('--dry-run') || process.env.DRY_RUN === '1';
  const once = preflightMode || dryRun || args.has('--once') || process.env.ONCE === '1';
  const priv = loadPrivate();

  let commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    if (!dryRun && !preflightMode) {
      throw new Error('RACE_COMMIT8 must be exactly 8 hex characters of the submitted commit for live orders');
    }
    if (commit8) warn(`RACE_COMMIT8="${commit8}" is not 8 hex; using dummy dryrun00 for this non-live run`);
    commit8 = 'dryrun00';
    log('commit8=dryrun00 (DUMMY — dry-run/preflight only, never a live tag)');
  }
  if (!dryRun && !priv.apiKey) {
    throw new Error('live mode needs an API key via PREDICTED_PRIVATE_PATH or CT_API_KEY');
  }

  const stateFile = statePath();
  const state = loadState(stateFile);
  const ctx = { state, stateFile, apiKey: priv.apiKey, handle: priv.handle, dryRun, commit8 };
  log(`Arus Balik Crypto Desk starting mode=${preflightMode ? 'PREFLIGHT' : dryRun ? 'DRY-RUN' : 'LIVE'} once=${once} commit8=${commit8} state=${stateFile} key=${priv.apiKey ? 'configured' : 'none'} handle=${priv.handle || 'n/a'}`);

  if (preflightMode) {
    const ok = await preflight(ctx);
    process.exit(ok ? 0 : 1);
  }

  const pollSec = Math.max(60, num(process.env.POLL_INTERVAL_SEC) || 1800);
  for (;;) {
    try {
      await tick(ctx);
    } catch (err) {
      warn(`tick error: ${err.message}`);
      if (once) process.exit(1);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[${nowIso()}] fatal: ${err.message}`);
    process.exit(1);
  });
}
