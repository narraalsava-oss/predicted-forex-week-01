// Harborline FX Steady — live bot for predicted-forex-week-01 (Node 22+, stdlib only).
//
// Strategy (built for MPPM gamma=10 over five 17:00-New-York splits, where one
// bad split can erase four good ones): a diversified major-pair basket whose
// USD factor partially cancels, volatility-targeted gross exposure of roughly
// 40-120% of equity (never leveraged beyond ~1.2x, so liquidation is out of
// reach by construction), mean-reversion entries only at stretched z-scores
// that the longer trend does not strongly oppose, a small momentum tilt when
// two horizons agree, and hard distribution-shaping locks per trading day:
// bank +$350, trail a +$200 peak back to +$80, stop the day at -$300.
//
// predicted.gg serves no quotes, so prices come from Kraken's keyless public
// ticker + hourly OHLC. A stale or inconsistent feed means no new orders.
//
// Run one idempotent tick (the default; safe to cron every 15-30 minutes):
//   CT_API_KEY=... COMMIT8=<submitted commit, first 8 hex> node bot.mjs
// Optional: BOT_LOOP=1 (repeat), FX_DRY_RUN=1 (read + plan, send nothing),
// FX_SELFTEST=1 (offline unit checks), FX_STATE_PATH=<file outside the repo>.
// The agent key and the order counter live only in env/state, never in code.
// Every race order is tagged mf1.<commit8>.<n> with the counter reserved and
// persisted to state before the order is sent.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KRAKEN = 'https://api.kraken.com/0/public';
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = resolve(process.env.FX_STATE_PATH || join(HERE, '..', '..', 'fx-state.json'));
const HEARTBEAT_PATH = resolve(process.env.FX_HEARTBEAT_PATH || join(HERE, '..', '..', 'fx-heartbeat.json'));

// Majors only. feed = Kraken public pair name; usdSign = direction of USD
// exposure when long the pair (long EUR-USD is short dollars, long USD-JPY
// is long dollars), used to cap the basket's net dollar factor.
const UNIVERSE = [
  { pair: 'EUR-USD', feed: 'EUR/USD', usdSign: -1 },
  { pair: 'GBP-USD', feed: 'GBP/USD', usdSign: -1 },
  { pair: 'AUD-USD', feed: 'AUD/USD', usdSign: -1 },
  { pair: 'USD-CAD', feed: 'USD/CAD', usdSign: 1 },
  { pair: 'USD-JPY', feed: 'USD/JPY', usdSign: 1 },
  { pair: 'USD-CHF', feed: 'USD/CHF', usdSign: 1 },
];

const CFG = {
  grossMin: 0.4, // vol-targeted gross notional band, fraction of equity
  grossMax: 1.2,
  pairCap: 0.35, // per-pair target cap, fraction of equity
  orderCap: 0.15, // per-order slice cap (venue allows 25%)
  netUsdCap: 0.45, // |net USD factor| cap, fraction of equity
  minDeltaUsd: 750, // ignore rebalances smaller than this (spread churn)
  zEntry: 1.6, // fade stretch beyond this z-score
  zEntryHoliday: 1.9, // thinner tape Mon 28 / Thu 31 Dec: demand more stretch
  spreadCapBps: 8, // skip a pair whose feed spread is wider than this
  profitLockUsd: 350, // bank the day
  trailArmUsd: 200, // day peak that arms the trailing lock
  trailFloorUsd: 80, // give-back level that flattens
  drawdownStopUsd: -300, // stop the day
  weekGuardLossUsd: -600, // halve gross for the rest of the week
  weekGuardGainUsd: 900, // halve gross to protect the banked MPPM
  pairStopFrac: -0.0035, // per-pair stop vs entry notional
  newYearGrossCap: 0.4, // into the Thu 31 Dec close / New Year gap
  financingGrossCap: 0.5, // Wed afternoon, before triple overnight financing
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}
const logReturns = (closes) => closes.slice(1).map((c, i) => Math.log(c / closes[i]));

// ---------- New York clock / trading-day rules ----------
// Intl gives the wall clock in America/New_York without any dependency.
function nyClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return { date, weekday: get('weekday'), minutes };
}

// The split a moment belongs to: the trading day ending at the next 17:00 NY.
function tradingDayKey(now = new Date()) {
  const ny = nyClock(now);
  if (ny.minutes < 17 * 60) return ny.date;
  const next = new Date(now.getTime() + 24 * 3600 * 1000);
  return nyClock(next).date;
}

// Returns { orders: 'open'|'reduce-only'|'closed', reason, grossCap, flatten }
function timeRules(now = new Date()) {
  const ny = nyClock(now);
  const m = ny.minutes;
  // New Year closure: Thu 31 Dec 17:00 NY -> Sun 3 Jan 17:00 NY.
  const closedWindow =
    (ny.date === '2026-12-31' && m >= 17 * 60) ||
    ['2027-01-01', '2027-01-02'].includes(ny.date) ||
    (ny.date === '2027-01-03' && m < 17 * 60);
  if (closedWindow) return { orders: 'closed', reason: 'new-year closure', grossCap: 1, flatten: false };
  // Ordinary weekend: Fri 17:00 -> Sun 17:00 NY.
  if ((ny.weekday === 'Fri' && m >= 17 * 60) || ny.weekday === 'Sat' || (ny.weekday === 'Sun' && m < 17 * 60)) {
    return { orders: 'closed', reason: 'weekend', grossCap: 1, flatten: false };
  }
  // Daily rollover pause 16:55-17:15 NY takes no orders.
  if (m >= 16 * 60 + 55 && m < 17 * 60 + 15) {
    return { orders: 'closed', reason: 'rollover pause', grossCap: 1, flatten: false };
  }
  // Final split: be flat in cash well before Mon 4 Jan 17:00 NY.
  if (ny.date === '2027-01-04' && m >= 16 * 60 + 30) {
    return { orders: 'open', reason: 'final flatten', grossCap: 0, flatten: true };
  }
  // Into the New Year gap, carry at most 40% gross.
  if (ny.date === '2026-12-31' && m >= 14 * 60) {
    return { orders: 'open', reason: 'new-year gap trim', grossCap: CFG.newYearGrossCap, flatten: false };
  }
  // Wednesday triple financing (Thursday for USD-CAD): unknown sign, so cut.
  if (ny.weekday === 'Wed' && m >= 14 * 60 && m < 17 * 60) {
    return { orders: 'open', reason: 'triple-financing brake', grossCap: CFG.financingGrossCap, flatten: false };
  }
  // Late in the split: no fresh entries, only locks/stops/reductions.
  if (m >= 16 * 60 + 30 && m < 17 * 60) {
    return { orders: 'reduce-only', reason: 'into split close', grossCap: 1, flatten: false };
  }
  return { orders: 'open', reason: 'market open', grossCap: 1, flatten: false };
}

const isHolidayThin = (dateKey) => dateKey === '2026-12-28' || dateKey === '2026-12-31';

// ---------- state (outside the repo; counter reserved before send) ----------
function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fall through */ }
  }
  return { counter: 0, weekStartEquity: null, dayKey: null, dayStartEquity: null, dayPeakPnl: 0, dayLocked: null, pairCooldown: {} };
}
function saveState(state) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, STATE_PATH);
}
function heartbeat(info) {
  try {
    mkdirSync(dirname(HEARTBEAT_PATH), { recursive: true });
    writeFileSync(HEARTBEAT_PATH, `${JSON.stringify({ at: new Date().toISOString(), ...info }, null, 2)}\n`);
  } catch { /* heartbeat must never break a tick */ }
}

// ---------- HTTP ----------
async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status} ${url}: non-JSON reply`); }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
  return body;
}
function api(key, path, init = {}) {
  return fetchJson(`${API}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
  });
}

// ---------- price feed (Kraken public, keyless) ----------
async function krakenTicker(feedNames) {
  const doc = await fetchJson(`${KRAKEN}/Ticker?assetVersion=1&pair=${feedNames.join(',')}`);
  if (!doc.result) throw new Error(`kraken ticker: ${(doc.error ?? []).join(', ') || 'no result'}`);
  const out = {};
  for (const name of feedNames) {
    const row = doc.result[name];
    if (!row) continue;
    const ask = Number(row.a?.[0]); const bid = Number(row.b?.[0]);
    if (!(ask > 0) || !(bid > 0) || ask < bid) continue;
    out[name] = { mid: (ask + bid) / 2, spreadBps: ((ask - bid) / ((ask + bid) / 2)) * 10000 };
  }
  return out;
}
async function krakenHourlyCloses(feedName) {
  const doc = await fetchJson(`${KRAKEN}/OHLC?assetVersion=1&pair=${feedName}&interval=60`);
  if (!doc.result) throw new Error(`kraken ohlc ${feedName}: ${(doc.error ?? []).join(', ') || 'no result'}`);
  const rows = Object.values(doc.result).find(Array.isArray) ?? [];
  return rows.map((r) => ({ t: Number(r[0]) * 1000, close: Number(r[4]) })).filter((r) => r.close > 0);
}

// Freshness: the newest hourly candle must be current (started within the
// last two hours) and the live ticker must agree with its close. Anything
// else is treated as a stale feed and blocks new orders for that pair.
function feedIsFresh(candles, tickerMid, nowMs) {
  if (!candles.length || !(tickerMid > 0)) return false;
  const last = candles[candles.length - 1];
  if (nowMs - last.t > 2 * 3600 * 1000) return false;
  return Math.abs(tickerMid / last.close - 1) < 0.005;
}

// ---------- signal ----------
// z: stretch of price vs its 24h mean, in units of 24h realized volatility.
// trend: 72h drift in the same units. Fade stretch unless the trend is
// strongly with the stretch (do not catch a knife); add a momentum tilt
// only when 24h and 72h drifts agree and price is not already stretched.
function pairSignal(closes, holidayThin) {
  if (closes.length < 80) return null;
  const px = closes[closes.length - 1];
  const day = closes.slice(-25);
  // Robust (MAD) hourly volatility: one jump candle must not inflate the
  // very yardstick that decides whether the move counts as stretched.
  const rets = logReturns(closes.slice(-73));
  const med = [...rets].sort((a, b) => a - b)[Math.floor(rets.length / 2)];
  const hourlyVol = 1.4826 * [...rets.map((r) => Math.abs(r - med))].sort((a, b) => a - b)[Math.floor(rets.length / 2)] || stdev(rets);
  const dailyVol = Math.max(hourlyVol * Math.sqrt(24), 0.0012);
  const z = Math.log(px / mean(day)) / dailyVol;
  const drift24 = Math.log(px / closes[closes.length - 25]) / dailyVol;
  // Trend into the stretch, lagged 6h so the stretch itself does not count
  // as the trend that would veto fading it.
  const drift72 = Math.log(closes[closes.length - 7] / closes[closes.length - 73]) / dailyVol;
  const zEntry = holidayThin ? CFG.zEntryHoliday : CFG.zEntry;
  let score = 0;
  if (Math.abs(z) >= zEntry) {
    const trendWithStretch = Math.sign(drift72) === Math.sign(z) && Math.abs(drift72) > 1.2;
    if (!trendWithStretch) score = -Math.sign(z) * clamp((Math.abs(z) - zEntry) / 1.2 + 0.55, 0.55, 1);
  } else if (Math.sign(drift24) === Math.sign(drift72) && Math.abs(drift24) > 0.7 && Math.abs(z) < 1) {
    score = Math.sign(drift24) * 0.45; // slow momentum tilt, half size
  } else if (Math.abs(drift72) > 0.35 && Math.abs(z) < zEntry) {
    // Core basket leg: a small diversified base position along the 72h
    // drift, so the basket is normally invested (and fills accumulate)
    // even in a week with no stretched z-scores to fade.
    score = Math.sign(drift72) * 0.25;
  }
  return { score, z, drift24, drift72, dailyVol };
}

// Turn per-pair scores into signed target weights (fraction of equity).
// Vol-targeted: quieter pairs carry more; total gross lands in the
// 40-120% band scaled by how much signal the basket actually has, the
// per-pair cap binds, and the net USD factor is capped by trimming the
// dominant side so the basket is not one disguised dollar bet.
function targetWeights(signals, grossCapFrac) {
  // Risk-target each pair at ~0.18% of equity per day at full score, then
  // cap by conviction: a half-size momentum tilt may not take the full
  // per-pair cap just because holiday volatility is low.
  const raw = signals.map((s) => (s ? (s.score * 0.0018) / Math.max(s.dailyVol, 0.0015) : 0));
  const capped = raw.map((w, i) => {
    const cap = CFG.pairCap * (0.4 + 0.6 * Math.abs(signals[i]?.score ?? 0));
    return clamp(w, -cap, cap);
  });
  let gross = capped.reduce((a, w) => a + Math.abs(w), 0);
  const signalMass = signals.reduce((a, s) => a + (s ? Math.abs(s.score) : 0), 0);
  const grossTarget = clamp(0.35 + 0.28 * signalMass, CFG.grossMin, CFG.grossMax) * grossCapFrac;
  let weights = capped;
  if (gross > grossTarget && gross > 0) weights = capped.map((w) => (w * grossTarget) / gross);
  if (gross > 0 && gross < grossTarget && signalMass >= 1) {
    // Scale a real multi-pair signal up toward the gross target (never past
    // the absolute per-pair cap); a lone weak leg stays small.
    const factor = Math.min(grossTarget / gross, 1.6);
    weights = capped.map((w) => clamp(w * factor, -CFG.pairCap, CFG.pairCap));
  }
  // Net USD factor cap.
  const netUsd = weights.reduce((a, w, i) => a + w * UNIVERSE[i].usdSign, 0);
  if (Math.abs(netUsd) > CFG.netUsdCap) {
    const excess = Math.abs(netUsd) - CFG.netUsdCap;
    const dominant = weights.map((w, i) => w * UNIVERSE[i].usdSign).filter((x) => Math.sign(x) === Math.sign(netUsd));
    const dominantMass = dominant.reduce((a, x) => a + Math.abs(x), 0);
    if (dominantMass > 0) {
      weights = weights.map((w, i) => {
        const usd = w * UNIVERSE[i].usdSign;
        if (Math.sign(usd) !== Math.sign(netUsd)) return w;
        return w * (1 - (excess * Math.abs(usd)) / dominantMass / Math.abs(usd || 1));
      });
    }
  }
  gross = weights.reduce((a, w) => a + Math.abs(w), 0);
  return { weights, gross };
}

// ---------- locks (the distribution-shaping edge under gamma=10) ----------
// Pure function so the self-test can pin the arithmetic. dayPnl is equity
// minus equity at the start of the current NY split.
function lockDecision({ dayPnl, dayPeakPnl, weekPnl }) {
  if (dayPnl >= CFG.profitLockUsd) return { action: 'flatten', reason: `profit lock +$${dayPnl.toFixed(0)}` };
  if (dayPeakPnl >= CFG.trailArmUsd && dayPnl <= CFG.trailFloorUsd) {
    return { action: 'flatten', reason: `trailing lock peak +$${dayPeakPnl.toFixed(0)} -> +$${dayPnl.toFixed(0)}` };
  }
  if (dayPnl <= CFG.drawdownStopUsd) return { action: 'flatten', reason: `drawdown stop $${dayPnl.toFixed(0)}` };
  const weekScale = weekPnl <= CFG.weekGuardLossUsd || weekPnl >= CFG.weekGuardGainUsd ? 0.5 : 1;
  return { action: 'trade', reason: weekScale < 1 ? 'week guard: gross halved' : 'no lock', weekScale };
}

// ---------- quantity handling ----------
// qty is in base currency. USD value of one base unit: the price when the
// quote is USD (EUR-USD), else 1 (USD-JPY: one unit is one dollar).
function usdPerBaseUnit(pair, price) {
  return pair.endsWith('-USD') ? price : 1;
}
function floorToStep(qty, step) {
  if (!(step > 0)) return qty;
  const units = Math.floor(qty / step + 1e-9);
  const floored = units * step;
  const decimals = Math.min(10, Math.max(0, -Math.floor(Math.log10(step))));
  return Number(floored.toFixed(decimals));
}
function qtyText(qty, step) {
  const decimals = step > 0 ? Math.min(10, Math.max(0, -Math.floor(Math.log10(step)))) : 8;
  return qty.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

// Pick the listed instrument for a pair: Kraken venue first (its book is the
// same venue our price feed reads), else Massive FX. Null = not listed now.
function pickInstrument(instruments, pair) {
  const listed = instruments.filter((i) => i.symbol?.startsWith(`${pair}.`) && !i.close_only);
  return listed.find((i) => i.symbol === `${pair}.KRAKEN`) ?? listed[0] ?? null;
}

// ---------- one tick ----------
async function tick({ key, commit8, dryRun }) {
  const now = new Date();
  const state = loadState();
  const rules = timeRules(now);
  const dayKey = tradingDayKey(now);

  const [account, positionsDoc, instrumentsDoc] = await Promise.all([
    api(key, '/v1/account'),
    api(key, '/v1/positions'),
    api(key, '/v1/instruments?asset_class=fx'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error(`account equity unreadable: ${account.equity}`);
  const positions = new Map();
  for (const p of positionsDoc.items ?? []) {
    if (p.asset_class === 'fx') positions.set(p.symbol, p);
  }
  const instruments = instrumentsDoc.items ?? [];

  if (state.weekStartEquity == null) state.weekStartEquity = equity;
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.dayPeakPnl = 0;
    state.dayLocked = null;
    state.pairCooldown = {};
  }
  const dayPnl = equity - state.dayStartEquity;
  state.dayPeakPnl = Math.max(state.dayPeakPnl, dayPnl);
  const weekPnl = equity - state.weekStartEquity;
  const lock = state.dayLocked
    ? { action: 'flatten', reason: `day already locked (${state.dayLocked})`, weekScale: 1 }
    : lockDecision({ dayPnl, dayPeakPnl: state.dayPeakPnl, weekPnl });
  if (lock.action === 'flatten' && !state.dayLocked) state.dayLocked = lock.reason;

  const flattenAll = lock.action === 'flatten' || rules.flatten;
  const grossCapFrac = flattenAll ? 0 : rules.grossCap * (lock.weekScale ?? 1);

  // Prices + signals (skipped entirely when flattening: closing needs no view).
  const ticker = flattenAll ? {} : await krakenTicker(UNIVERSE.map((u) => u.feed));
  const signals = [];
  const pairInfo = [];
  for (const u of UNIVERSE) {
    const inst = pickInstrument(instruments, u.pair);
    const held = [...positions.values()].find((p) => p.symbol.startsWith(`${u.pair}.`));
    const symbol = held?.symbol ?? inst?.symbol ?? null;
    const tickRow = ticker[u.feed];
    let signal = null;
    let fresh = false;
    // The feed spread is the Kraken book's; for a Massive FX instrument it
    // is only a sanity proxy, so the cap there is wider.
    const spreadCap = inst?.symbol.endsWith('.MASSIVE_FX') ? 30 : CFG.spreadCapBps;
    if (!flattenAll && inst && tickRow && tickRow.spreadBps <= spreadCap) {
      const candles = await krakenHourlyCloses(u.feed);
      fresh = feedIsFresh(candles, tickRow.mid, now.getTime());
      if (fresh) signal = pairSignal(candles.map((c) => c.close), isHolidayThin(dayKey));
    }
    signals.push(signal);
    pairInfo.push({ ...u, inst, held, symbol, price: tickRow?.mid ?? null, spreadBps: tickRow?.spreadBps ?? null, fresh, signal });
  }
  const { weights, gross } = flattenAll
    ? { weights: UNIVERSE.map(() => 0), gross: 0 }
    : targetWeights(signals, grossCapFrac);

  const plan = [];
  for (let i = 0; i < UNIVERSE.length; i++) {
    const info = pairInfo[i];
    if (!info.symbol) continue;
    const heldQty = Number(info.held?.qty ?? 0);
    const heldNotional = info.held
      ? Number(info.held.market_value ?? heldQty * usdPerBaseUnit(info.pair, info.price ?? Number(info.held.avg_cost ?? 0)))
      : 0;
    let targetNotional = weights[i] * equity;
    // Per-pair stop: cut a pair that is down 0.35% against its entry and
    // leave it alone for the rest of the split.
    const pairPnl = Number(info.held?.unrealized_pnl ?? 0);
    if (info.held && heldNotional !== 0 && pairPnl <= CFG.pairStopFrac * Math.abs(heldNotional) && pairPnl < -50) {
      targetNotional = 0;
      state.pairCooldown[info.pair] = dayKey;
    }
    if (state.pairCooldown[info.pair] === dayKey && !flattenAll) targetNotional = 0;
    // No fresh entries late in the split or on a stale feed: reductions only.
    if (!flattenAll && (rules.orders === 'reduce-only' || !info.fresh)) {
      if (Math.abs(targetNotional) > Math.abs(heldNotional) || Math.sign(targetNotional) !== Math.sign(heldNotional)) {
        targetNotional = heldNotional;
      }
    }
    // A flip goes through flat first; the other side waits for the next tick.
    if (heldNotional !== 0 && targetNotional !== 0 && Math.sign(targetNotional) !== Math.sign(heldNotional)) {
      targetNotional = 0;
    }
    const delta = targetNotional - heldNotional;
    plan.push({ ...info, heldQty, heldNotional, targetNotional, delta });
  }

  const summary = {
    dayKey, equity: Math.round(equity), dayPnl: Math.round(dayPnl), weekPnl: Math.round(weekPnl),
    rules: rules.reason, lock: lock.reason, grossPct: Math.round(gross * 100),
    pairs: plan.map((p) => ({
      pair: p.pair, symbol: p.symbol, price: p.price, spreadBps: p.spreadBps?.toFixed(1),
      fresh: p.fresh, z: p.signal ? Number(p.signal.z.toFixed(2)) : null,
      score: p.signal ? Number(p.signal.score.toFixed(2)) : null,
      heldUsd: Math.round(p.heldNotional), targetUsd: Math.round(p.targetNotional),
    })),
  };
  console.log(JSON.stringify(summary));

  if (rules.orders === 'closed') {
    heartbeat({ ...summary, action: 'closed, no orders' });
    saveState(state);
    return summary;
  }

  let sent = 0;
  for (const p of plan) {
    if (Math.abs(p.delta) < CFG.minDeltaUsd && p.targetNotional !== 0) continue;
    if (p.delta === 0) continue;
    const closing = p.targetNotional === 0 && p.heldQty !== 0;
    if (!closing && Math.abs(p.delta) < CFG.minDeltaUsd) continue;
    const sliceUsd = Math.sign(p.delta) * Math.min(Math.abs(p.delta), CFG.orderCap * equity);
    const price = p.price ?? Number(p.held?.mark_price ?? p.held?.avg_cost ?? 0);
    if (!(price > 0)) continue;
    const unit = usdPerBaseUnit(p.pair, price);
    const inst = p.inst ?? instruments.find((x) => x.symbol === p.symbol);
    const step = Number(inst?.qty_increment ?? 0);
    const minQty = Number(inst?.min_qty ?? 0);
    let qty;
    if (closing && Math.abs(p.delta) >= Math.abs(p.heldNotional) - 1) {
      qty = Math.abs(p.heldQty); // exact close, no dust left behind
    } else {
      qty = floorToStep(Math.abs(sliceUsd) / unit, step);
    }
    if (!(qty > 0) || (minQty > 0 && qty < minQty && !closing)) continue;
    const side = sliceUsd > 0 ? 'buy' : 'sell';
    if (dryRun) {
      console.log(`DRY ${side} ${qtyText(qty, step)} ${p.symbol} (~$${Math.abs(sliceUsd).toFixed(0)})`);
      continue;
    }
    // Reserve the tag counter and persist BEFORE sending: a crash after the
    // send can never reuse a client_order_id.
    state.counter += 1;
    saveState(state);
    const clientOrderId = `mf1.${commit8}.${state.counter}`;
    try {
      const accepted = await api(key, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: clientOrderId, symbol: p.symbol, asset_class: 'fx',
          side, type: 'market', qty: qtyText(qty, step), time_in_force: 'gtc',
        }),
      });
      sent += 1;
      console.log(`sent ${clientOrderId} ${side} ${qtyText(qty, step)} ${p.symbol} status=${accepted.order?.status} filled=${accepted.order?.filled_qty ?? '?'}`);
    } catch (err) {
      console.error(`order ${clientOrderId} refused: ${err.message}`);
    }
  }
  heartbeat({ ...summary, action: dryRun ? 'dry-run' : `sent ${sent} order(s)`, counter: state.counter });
  saveState(state);
  return summary;
}

// ---------- offline self-test ----------
function selfTest() {
  const check = (name, cond) => { if (!cond) throw new Error(`selftest failed: ${name}`); console.log(`ok ${name}`); };
  check('profit lock', lockDecision({ dayPnl: 360, dayPeakPnl: 360, weekPnl: 360 }).action === 'flatten');
  check('trailing lock', lockDecision({ dayPnl: 75, dayPeakPnl: 240, weekPnl: 75 }).action === 'flatten');
  check('trailing not armed', lockDecision({ dayPnl: 75, dayPeakPnl: 150, weekPnl: 75 }).action === 'trade');
  check('drawdown stop', lockDecision({ dayPnl: -310, dayPeakPnl: 0, weekPnl: -310 }).action === 'flatten');
  check('week guard halves', lockDecision({ dayPnl: 0, dayPeakPnl: 0, weekPnl: -700 }).weekScale === 0.5);
  check('week gain guard halves', lockDecision({ dayPnl: 0, dayPeakPnl: 0, weekPnl: 950 }).weekScale === 0.5);
  check('qty floor step 1', floorToStep(12345.9, 1) === 12345);
  check('qty floor fine step', Math.abs(floorToStep(1.234567891, 0.00000001) - 1.23456789) < 1e-9);
  check('qty text', qtyText(12345, 1) === '12345' && qtyText(0.5, 0.00000001) === '0.5');
  check('usd per unit', usdPerBaseUnit('EUR-USD', 1.07) === 1.07 && usdPerBaseUnit('USD-JPY', 162) === 1);
  // Noisy range, dip through the last day, then snap back above the range:
  // stretched vs the 24h mean while the 72h drift is still small, so the
  // fade is allowed. Deterministic LCG noise, ~0.04% hourly steps.
  let seed = 123456789;
  const noise = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed / 2147483648 - 0.5) * 0.0008; };
  const stretched = [];
  let level = 1.07;
  for (let i = 0; i < 100; i++) {
    level += noise() + (1.07 - level) * 0.05;
    if (i >= 75 && i < 99) level -= 0.00035;
    stretched.push(level);
  }
  stretched[99] = 1.0745;
  const sig = pairSignal(stretched, false);
  check('fade stretched up-move', sig && sig.score < 0);
  const { weights, gross } = targetWeights([sig, sig, sig, sig, sig, sig], 1);
  check('gross within band', gross <= CFG.grossMax + 1e-9);
  check('pair cap', weights.every((w) => Math.abs(w) <= CFG.pairCap + 1e-9));
  const netUsd = weights.reduce((a, w, i) => a + w * UNIVERSE[i].usdSign, 0);
  check('net usd cap', Math.abs(netUsd) <= CFG.netUsdCap + 1e-6);
  check('rollover closed', timeRules(new Date('2026-12-29T22:00:00Z')).orders === 'closed'); // 17:00 NY
  check('new year closed', timeRules(new Date('2027-01-01T15:00:00Z')).orders === 'closed');
  check('final flatten', timeRules(new Date('2027-01-04T21:45:00Z')).flatten === true); // 16:45 NY
  check('market open tue', timeRules(new Date('2026-12-29T15:00:00Z')).orders === 'open'); // 10:00 NY
  check('tag format', /^mf1\.[0-9a-f]{8}\.\d+$/.test(`mf1.${'abcd1234'}.${7}`));
  check('stale feed rejected', !feedIsFresh([{ t: Date.now() - 5 * 3600e3, close: 1.07 }], 1.07, Date.now()));
  console.log('selftest: all checks passed');
}

// ---------- entry ----------
async function main() {
  if (process.env.FX_SELFTEST === '1') { selfTest(); return; }
  const key = process.env.CT_API_KEY?.trim();
  if (!key) throw new Error('CT_API_KEY is required (agent key, env only, never committed)');
  const commit8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const dryRun = process.env.FX_DRY_RUN === '1';
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('COMMIT8 (or RACE_COMMIT8) must be the first 8 hex chars of the submitted commit');
  }
  const once = process.env.BOT_LOOP !== '1';
  const intervalSec = Math.max(60, Number(process.env.BOT_INTERVAL_SEC ?? 900));
  for (;;) {
    try {
      await tick({ key, commit8, dryRun });
    } catch (err) {
      console.error(`tick failed: ${err.message}`);
      heartbeat({ action: 'tick failed', error: err.message });
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
