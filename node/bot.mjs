// Steady Tide: a low-variance crypto perpetuals bot for predicted-perps-week-01.
//
// Scoring is annualized MPPM at gamma = 10 over UTC daily splits, which
// punishes variance roughly like (gamma/2) * sigma^2 and sends any
// liquidation to the -100 floor. So this bot is built to earn a small,
// steady excess return rather than to swing: modest gross exposure, no
// leverage in practice, volatility-scaled sizing, a daily loss brake, and
// a scheduled flatten into the deadline. Beating the cash par floor
// (MPPM > 0) with a shallow drawdown is the whole game.
//
// Strategy sketch
//   - Universe: BTC, ETH and SOL USD perpetuals on predicted.gg
//     (<BASE>-PERP.HYPERLIQUID, asset_class "crypto"), long or short.
//   - Prices and funding come from Hyperliquid's public info API
//     (predicted.gg serves account/positions/orders, no quotes). History
//     is seeded from 15-minute candles so the first decision is informed
//     instead of waiting for samples to accumulate.
//   - Signal per coin: trend of log price, blending a fast/slow EMA gap
//     with multi-hour momentum, both normalised by realised volatility.
//     The blend is squashed with tanh into [-1, 1].
//   - Sizing: target notional = signal * per-coin cap, where the cap
//     shrinks when realised volatility is high. Gross exposure is capped
//     well below equity; a single order never exceeds a small fraction
//     of equity, far under the venue's 25%-per-order rule.
//   - Funding tilt: hourly funding is read with the prices; paying a
//     rich funding rate trims the position that pays it, collecting one
//     is allowed to keep a little more size.
//   - Risk brakes: if equity falls more than a set amount inside one UTC
//     day, targets halve; past a harder limit the bot flattens and sits
//     out until the next UTC day. A per-position stop cuts a loser that
//     has cost too much equity on its own.
//   - Rebalance band: orders only fire when the gap to target is worth
//     the spread, and at most one order per coin per decision tick, so
//     turnover (and fee/funding churn) stays low.
//   - Deadline: exposure is wound down linearly over the final hours so
//     the book is flat before the race window closes; after the deadline
//     the bot only flattens, never opens.
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" with a
// monotonically increasing counter persisted in the state file, so a
// restart never reuses an id. State (counter, day anchor, entry marks)
// is written atomically after every cycle.
//
// Environment (never commit keys):
//   CT_API_KEY        API key of the bound predicted.gg agent (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL API base (default https://api.predicted.gg)
//   BOT_STATE         state file path (default ./bot-state.json)
//   POLL_SEC          seconds between cycles (default 60)
//   ONCE              "1" runs one cycle and exits
//   SELFTEST          "1" runs the offline signal/sizing checks and exits

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_DEFAULT = 'https://api.predicted.gg';
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const DEADLINE_MS = Date.parse('2027-01-02T23:48:00Z');
const WIND_DOWN_START_MS = Date.parse('2027-01-02T16:48:00Z'); // last 7 hours
const FLAT_BY_MS = Date.parse('2027-01-02T23:18:00Z'); // flat 30 min early

const COINS = [
  { base: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID', weight: 1.0, qtyDecimals: 5 },
  { base: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID', weight: 0.85, qtyDecimals: 4 },
  { base: 'SOL', symbol: 'SOL-PERP.HYPERLIQUID', weight: 0.7, qtyDecimals: 2 },
];

// Risk budget, as fractions of equity. Deliberately unambitious: at
// gamma = 10 a 1% daily sigma costs about as much score as a 5% daily
// mean earns, so the book targets well under 1% daily volatility.
const PER_COIN_CAP = 0.13; // max |notional| per coin at calm volatility
const GROSS_CAP = 0.32; // max summed |notional|
const ORDER_CAP = 0.09; // max notional moved by one order
const BAND_FRAC = 0.014; // ignore gaps to target smaller than this
const BAND_MIN_USD = 1200;
const DAY_SOFT_LOSS = 0.011; // halve targets past -1.1% in a UTC day
const DAY_HARD_LOSS = 0.022; // flatten and halt past -2.2% in a UTC day
const POSITION_STOP_FRAC = 0.009; // cut a position down 0.9% of equity
const TARGET_DAILY_VOL = 0.016; // realised-vol anchor for sizing
const DECISION_SEC = 300; // rebalance at most every 5 minutes (risk exits exempt)

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// ---------------------------------------------------------------- prices

async function postJson(url, body, headers = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 240)}`);
  return JSON.parse(text);
}

async function getJson(url, headers = {}, timeoutMs = 20_000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', ...headers },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 240)}`);
  return JSON.parse(text);
}

/** Mark prices and hourly funding for the universe, from Hyperliquid. */
async function fetchMarket() {
  const [meta, ctxs] = await postJson(HL_INFO, { type: 'metaAndAssetCtxs' });
  const byName = new Map();
  meta.universe.forEach((asset, i) => byName.set(asset.name, ctxs[i] ?? {}));
  const market = new Map();
  for (const coin of COINS) {
    const ctx = byName.get(coin.base);
    const mark = Number(ctx?.markPx ?? ctx?.midPx);
    if (Number.isFinite(mark) && mark > 0) {
      market.set(coin.base, { mark, funding: Number(ctx?.funding ?? 0) || 0 });
    }
  }
  return market;
}

/** Seed close history from 15-minute candles (about two days). */
async function seedHistory(coin) {
  const start = Date.now() - 49 * 3600_000;
  const candles = await postJson(HL_INFO, {
    type: 'candleSnapshot',
    req: { coin: coin.base, interval: '15m', startTime: start },
  });
  return candles
    .map((c) => ({ t: Number(c.t), close: Number(c.c) }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0);
}

// ---------------------------------------------------------------- signal

function ema(values, span) {
  const k = 2 / (span + 1);
  let acc = values[0];
  for (const v of values.slice(1)) acc += k * (v - acc);
  return acc;
}

/** Realised daily volatility from 15-minute log returns. */
export function realisedDailyVol(closes) {
  if (closes.length < 9) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i += 1) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(96); // 96 quarter-hours per day
}

/**
 * Trend signal in [-1, 1]. EMA gap (roughly 2h vs 12h on 15m bars) and
 * 24h momentum, each scaled by realised vol so a quiet drift and a wild
 * spike of the same percentage do not size the same.
 */
export function trendSignal(closes) {
  if (closes.length < 40) return null;
  const logs = closes.map((c) => Math.log(c));
  const vol = realisedDailyVol(closes) ?? 0.03;
  // Volatility floors: in a dead-quiet tape the raw z-score explodes and
  // the signal pins at +-1 on noise. Floors keep a quiet drift sized
  // like a quiet drift, not like a breakout.
  const volEff = Math.max(vol, 0.012);
  const gap = ema(logs.slice(-96), 8) - ema(logs.slice(-96), 48);
  const mom24 = logs[logs.length - 1] - logs[Math.max(0, logs.length - 97)];
  const mom6 = logs[logs.length - 1] - logs[Math.max(0, logs.length - 25)];
  const z = (0.55 * gap) / (volEff * 0.22)
    + (0.3 * mom24) / volEff
    + (0.45 * mom6) / (volEff * 0.5);
  return { signal: Math.tanh(z), vol };
}

/**
 * Target notional for one coin. Volatility targeting: the calmer the
 * coin relative to the anchor, the closer to the cap a full signal
 * sizes; a volatility spike shrinks size before it can hurt.
 */
export function targetNotional({ equity, signal, vol, weight, funding, brake }) {
  const volScale = clamp(TARGET_DAILY_VOL / Math.max(vol, 0.004), 0.35, 1.25);
  let target = equity * PER_COIN_CAP * weight * volScale * signal;
  // Funding tilt: annualised funding beyond ~35% against the position
  // trims it by up to a third; collecting rich funding keeps size.
  const annualFunding = funding * 24 * 365;
  const paying = Math.sign(target) * annualFunding; // >0 means we pay
  if (paying > 0.35) target *= clamp(1 - (paying - 0.35) * 0.45, 0.6, 1);
  return target * brake;
}

/** Wind-down multiplier: 1 until the final hours, then linear to 0. */
export function windDownFactor(nowMs) {
  if (nowMs >= FLAT_BY_MS) return 0;
  if (nowMs <= WIND_DOWN_START_MS) return 1;
  return (FLAT_BY_MS - nowMs) / (FLAT_BY_MS - WIND_DOWN_START_MS);
}

// ----------------------------------------------------------------- state

function loadState(path) {
  const fallback = { seq: Math.floor(Date.now() / 1000), day: '', dayStartEquity: 0, entries: {}, haltedDay: '' };
  if (!existsSync(path)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { ...fallback, ...parsed, seq: Math.max(parsed.seq ?? 0, fallback.seq) };
  } catch {
    return fallback;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

// ---------------------------------------------------------------- orders

function qtyText(qty, decimals) {
  const scale = 10 ** decimals;
  const floored = Math.floor(Math.abs(qty) * scale) / scale;
  return floored.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

async function placeOrder(cfg, state, request) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  const accepted = await postJson(
    `${cfg.baseUrl}/v1/orders`,
    { client_order_id: clientOrderId, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', ...request },
    { authorization: `Bearer ${cfg.apiKey}` },
    30_000,
  );
  const status = accepted.order?.status ?? 'accepted';
  const filled = accepted.order?.filled_qty ?? '?';
  log(`order ${clientOrderId} ${request.side} ${request.symbol} `
    + `${request.notional ? `$${request.notional}` : `qty ${request.qty}`} status=${status} filled=${filled}`);
  return accepted;
}

/**
 * Move one coin from its current signed notional toward target with a
 * single market order, capped per order. Buys go by notional; sells go
 * by quantity (exact held quantity when closing a long). If the venue
 * refuses the quantity form, retry once by notional: a refused order is
 * not an accepted order, so the tagged share is unaffected.
 */
async function moveToward(cfg, state, coin, price, currentQty, target, equity) {
  const current = currentQty * price;
  let delta = target - current;
  const cap = equity * ORDER_CAP;
  delta = clamp(delta, -cap, cap);
  const band = Math.max(BAND_MIN_USD, equity * BAND_FRAC);
  const closing = target === 0 && currentQty !== 0;
  if (!closing && Math.abs(delta) < band) return false;
  if (delta > 0) {
    await placeOrder(cfg, state, { symbol: coin.symbol, side: 'buy', notional: delta.toFixed(2) });
    return true;
  }
  const sellQty = closing && currentQty > 0
    ? String(currentQty)
    : qtyText(Math.abs(delta) / price, coin.qtyDecimals);
  if (!(Number(sellQty) > 0)) return false;
  try {
    await placeOrder(cfg, state, { symbol: coin.symbol, side: 'sell', qty: sellQty });
  } catch (err) {
    log(`sell qty form refused (${err.message}); retrying by notional`);
    await placeOrder(cfg, state, { symbol: coin.symbol, side: 'sell', notional: Math.abs(delta).toFixed(2) });
  }
  return true;
}

// ----------------------------------------------------------------- cycle

async function cycle(cfg, state, histories) {
  const auth = { authorization: `Bearer ${cfg.apiKey}` };
  const [account, positionList, market] = await Promise.all([
    getJson(`${cfg.baseUrl}/v1/account`, auth),
    getJson(`${cfg.baseUrl}/v1/positions`, auth),
    fetchMarket(),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((positionList.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]));

  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (state.day !== day) {
    state.day = day;
    state.dayStartEquity = equity;
    log(`new UTC day ${day}; anchor equity ${equity.toFixed(2)}`);
  }
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  let brake = 1;
  if (dayReturn <= -DAY_HARD_LOSS) {
    brake = 0;
    if (state.haltedDay !== day) log(`hard daily brake: ${(dayReturn * 100).toFixed(2)}% today, flattening`);
    state.haltedDay = day;
  } else if (dayReturn <= -DAY_SOFT_LOSS) {
    brake = 0.45;
  }
  if (state.haltedDay === day) brake = 0;
  brake *= windDownFactor(now);
  if (now >= DEADLINE_MS) brake = 0;

  // Refresh the tail of each history with the live mark (15m buckets).
  for (const coin of COINS) {
    const quote = market.get(coin.base);
    if (!quote) continue;
    const hist = histories.get(coin.base) ?? [];
    const bucket = Math.floor(now / 900_000) * 900_000;
    if (hist.length && hist[hist.length - 1].t === bucket) hist[hist.length - 1].close = quote.mark;
    else hist.push({ t: bucket, close: quote.mark });
    while (hist.length > 220) hist.shift();
    histories.set(coin.base, hist);
  }

  const plans = [];
  let gross = 0;
  for (const coin of COINS) {
    const quote = market.get(coin.base);
    const qty = positions.get(coin.symbol) ?? 0;
    if (!quote) {
      log(`${coin.base}: no quote this cycle, holding`);
      continue;
    }
    const closes = (histories.get(coin.base) ?? []).map((h) => h.close);
    const scored = trendSignal(closes);
    let target = 0;
    if (scored && brake > 0) {
      target = targetNotional({
        equity, signal: scored.signal, vol: scored.vol,
        weight: coin.weight, funding: quote.funding, brake,
      });
    }
    // Per-position stop: a loser that has cost too much equity is cut
    // regardless of signal. Entry mark is tracked in state.
    let urgent = brake === 0;
    const entry = state.entries[coin.symbol];
    if (qty !== 0 && entry?.mark > 0) {
      const pnl = qty * (quote.mark - entry.mark);
      if (pnl < -equity * POSITION_STOP_FRAC) {
        log(`${coin.base}: position stop, pnl ${pnl.toFixed(0)} vs entry ${entry.mark}`);
        target = 0;
        urgent = true;
      }
    }
    plans.push({ coin, quote, qty, target, urgent, signal: scored?.signal ?? null, vol: scored?.vol ?? null });
    gross += Math.abs(target);
  }
  // Correlation guard: BTC/ETH/SOL usually move together, so three
  // same-signed targets are closer to one big bet than three small
  // ones. When the book leans one way, tighten the gross cap.
  const net = plans.reduce((a, p) => a + p.target, 0);
  const lean = gross > 0 ? Math.abs(net) / gross : 0;
  const grossCap = equity * GROSS_CAP * (lean > 0.85 ? 0.78 : 1);
  if (gross > grossCap) {
    const scale = grossCap / gross;
    for (const plan of plans) plan.target *= scale;
  }
  // Decision pacing: ordinary rebalances wait for the 5-minute tick so
  // the bot does not chase every 60-second wiggle across the spread.
  // Risk exits (brake, stop, wind-down flatten) never wait.
  const sinceDecision = now - (state.lastDecisionMs ?? 0);
  const pacing = sinceDecision < DECISION_SEC * 1000 && brake > 0;
  let acted = false;

  for (const plan of plans) {
    const { coin, quote, qty, target } = plan;
    const current = qty * quote.mark;
    log(`${coin.base} mark=${quote.mark} funding/hr=${quote.funding} `
      + `signal=${plan.signal === null ? 'n/a' : plan.signal.toFixed(3)} `
      + `vol=${plan.vol === null ? 'n/a' : (plan.vol * 100).toFixed(2)}% `
      + `pos=$${current.toFixed(0)} target=$${target.toFixed(0)} equity=$${equity.toFixed(0)} brake=${brake.toFixed(2)}`);
    if (pacing && !plan.urgent) continue;
    try {
      const moved = await moveToward(cfg, state, coin, quote.mark, qty, target, equity);
      if (moved) {
        acted = true;
        // Refresh the entry mark whenever size changes materially; a
        // flat book forgets its entry.
        if (Math.abs(target) < 1) delete state.entries[coin.symbol];
        else state.entries[coin.symbol] = { mark: quote.mark, at: new Date(now).toISOString() };
      }
    } catch (err) {
      log(`${coin.base}: order failed, will retry next cycle: ${err.message}`);
    }
  }
  if (acted || !pacing) state.lastDecisionMs = now;
  saveState(cfg.statePath, state);
}

// --------------------------------------------------------------- selftest

function selftest() {
  const rising = Array.from({ length: 160 }, (_, i) => 100 * Math.exp(0.0006 * i));
  const falling = Array.from({ length: 160 }, (_, i) => 100 * Math.exp(-0.0006 * i));
  const flat = Array.from({ length: 160 }, () => 100);
  const up = trendSignal(rising);
  const down = trendSignal(falling);
  const none = trendSignal(flat);
  console.log('rising signal', up.signal.toFixed(3), 'vol', up.vol.toFixed(4));
  console.log('falling signal', down.signal.toFixed(3));
  console.log('flat signal', none.signal.toFixed(3));
  if (!(up.signal > 0.5 && down.signal < -0.5 && Math.abs(none.signal) < 0.05)) {
    throw new Error('signal selftest failed');
  }
  const calm = targetNotional({ equity: 100_000, signal: 1, vol: 0.016, weight: 1, funding: 0, brake: 1 });
  const wild = targetNotional({ equity: 100_000, signal: 1, vol: 0.08, weight: 1, funding: 0, brake: 1 });
  console.log('target calm', calm.toFixed(0), 'wild', wild.toFixed(0));
  if (!(calm > wild && calm <= 100_000 * PER_COIN_CAP * 1.26)) throw new Error('sizing selftest failed');
  if (windDownFactor(WIND_DOWN_START_MS - 1) !== 1 || windDownFactor(FLAT_BY_MS) !== 0) {
    throw new Error('wind-down selftest failed');
  }
  console.log('selftest ok');
}

// ------------------------------------------------------------------- main

async function main() {
  if (process.env.SELFTEST === '1') {
    selftest();
    return;
  }
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const cfg = {
    apiKey,
    commit8,
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || API_DEFAULT).replace(/\/+$/, ''),
    statePath: resolve(process.env.BOT_STATE?.trim() || 'bot-state.json'),
  };
  const pollSec = Math.max(20, Number(process.env.POLL_SEC) || 60);
  const state = loadState(cfg.statePath);
  const histories = new Map();
  for (const coin of COINS) {
    try {
      const seeded = await seedHistory(coin);
      histories.set(coin.base, seeded);
      log(`${coin.base}: seeded ${seeded.length} candles`);
    } catch (err) {
      log(`${coin.base}: candle seed failed (${err.message}); will accumulate live marks`);
      histories.set(coin.base, []);
    }
  }
  log(`Steady Tide starting: commit8=${commit8} poll=${pollSec}s state=${cfg.statePath}`);
  for (;;) {
    try {
      await cycle(cfg, state, histories);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
