// Mekong Calibrated Odds — live prediction-market bot for predicted-predictions-week-01.
// Paper markets on https://api.predicted.gg; agent key only from CT_API_KEY in
// the local environment, never committed. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with a persisted counter.
//
// Race window 2026-12-26T23:47Z .. 2027-01-02T23:47Z, scored by annualized
// MPPM(gamma=10) over 8 UTC day splits: variance is taxed hard, so the book
// is a cash-ballasted ladder of near-certain favourite contracts, mostly
// resolving inside the window, instead of a concentrated directional bet:
//   * Universe: open prediction instruments on predicted.gg, priced from
//     Polymarket's public gamma API (exact question match, slug cached).
//   * Favourite side only, price 0.90..0.9985, liquidity >= $25k, one name
//     per event, at most 3 names per theme cluster (Cuba, ceasefire, ...).
//   * Gross target 16% of equity across up to 16 names; weight grows with
//     sqrt(1-p) (more yield, a little more size), per-name cap 2.5%.
//   * Limit buys at reference + 0.003 so a fill never chases a spike.
//   * Stop: sell a name whose favourite price falls 0.08 from entry or
//     below 0.80. Take profit at 0.999. Daily top-up restores gross after
//     resolutions and keeps window fills comfortably above the >=10 gate.
//   * Flatten: sell everything from 3h before the deadline, market-sell any
//     remainder 20 minutes before it. Restart-safe state + pid lock.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const LOCK_FILE = STATE_FILE + '.lock';
const DEADLINE = Date.parse('2027-01-02T23:47:00Z');
const FLATTEN_FROM = DEADLINE - 3 * 3600_000;
const GROSS_TARGET = 0.16;
const TOPUP_GROSS = 0.12;
const MAX_PICKS = 16;
const PER_NAME_CAP = 0.025;
const PER_NAME_FLOOR = 0.004;
const THEMES = [
  ['cuba', /cuba/i], ['ceasefire', /ceasefire/i], ['iran', /iran/i],
  ['french-election', /french presidential/i], ['us-2028', /2028/i],
  ['fed', /\bfed\b|interest rates/i], ['ai-model', /ai model|ai-chip|export/i],
  ['leader-out', /out as|out before|resignation/i],
];

if (!KEY) { console.error('CT_API_KEY is required (local environment only)'); process.exit(1); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error('RACE_COMMIT8 must be 8 hex chars'); process.exit(1); }

// Duplicate-process guard: refuse to start if the lock pid is alive.
if (existsSync(LOCK_FILE)) {
  const oldPid = Number(readFileSync(LOCK_FILE, 'utf8').trim());
  if (oldPid && oldPid !== process.pid) {
    try { process.kill(oldPid, 0); console.error(`bot already running pid ${oldPid}`); process.exit(2); }
    catch { /* stale lock, take over */ }
  }
}
writeFileSync(LOCK_FILE, String(process.pid));

function log(event, fields = {}) { console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields })); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh below */ }
  }
  return { seq: 0, slugCache: {}, entries: {}, orders: [], built: false, lastTopupDate: null, flattenDone: false };
}
function saveState(state) { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
  return data;
}

async function gammaJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`gamma HTTP ${res.status}`);
  return res.json();
}

// Resolve a question to its Polymarket slug once (exact match), then cache.
async function slugFor(state, name) {
  if (state.slugCache[name]) return state.slugCache[name];
  const d = await gammaJson('https://gamma-api.polymarket.com/public-search?q=' + encodeURIComponent(name));
  for (const e of d.events || []) for (const m of e.markets || []) {
    if (m.question === name) { state.slugCache[name] = m.slug; saveState(state); return m.slug; }
  }
  state.slugCache[name] = null; saveState(state);
  return null;
}

async function refreshPrices(state, names) {
  const slugToName = new Map();
  for (const name of names) {
    const slug = await slugFor(state, name);
    if (slug) slugToName.set(slug, name);
    await sleep(120);
  }
  const out = new Map();
  const slugs = [...slugToName.keys()];
  for (let i = 0; i < slugs.length; i += 20) {
    const qs = slugs.slice(i, i + 20).map((s) => 'slug=' + encodeURIComponent(s)).join('&');
    const markets = await gammaJson('https://gamma-api.polymarket.com/markets?' + qs);
    for (const m of markets || []) {
      const prices = JSON.parse(m.outcomePrices || '[]').map(Number);
      if (prices.length >= 2) out.set(slugToName.get(m.slug), {
        slug: m.slug, yes: prices[0], no: prices[1], endDate: m.endDate,
        volume: Number(m.volume || 0), liquidity: Number(m.liquidity || 0),
      });
    }
  }
  return out;
}

async function scanUniverse(state) {
  const inst = await api('GET', '/v1/instruments?asset_class=prediction&resolution_status=open&limit=500');
  const items = (inst.items || []).filter((x) => x.tradable !== false && !x.close_only);
  const byName = new Map();
  for (const x of items) { if (!byName.has(x.name)) byName.set(x.name, []); byName.get(x.name).push(x); }
  const prices = await refreshPrices(state, [...byName.keys()]);
  const rows = [];
  for (const [name, xs] of byName) {
    const pr = prices.get(name);
    if (!pr) continue;
    const favSide = pr.yes >= pr.no ? 'yes' : 'no';
    const p = Math.max(pr.yes, pr.no);
    const instFav = xs.find((x) => x.outcome_side === favSide);
    if (!instFav) continue;
    rows.push({ name, symbol: instFav.symbol, eventId: instFav.event_id, side: favSide, p,
      yes: pr.yes, no: pr.no, endDate: pr.endDate, liquidity: pr.liquidity, volume: pr.volume });
  }
  return rows;
}

function themeOf(name) {
  for (const [theme, re] of THEMES) if (re.test(name)) return theme;
  return 'other:' + name.slice(0, 24);
}

function pickLadder(rows, heldSymbols, grossTarget, minP) {
  const now = Date.now();
  const cands = rows.filter((r) => {
    if (heldSymbols.has(r.symbol)) return false;
    if (r.p < minP || r.p > 0.9985) return false;
    if (r.liquidity < 25000) return false;
    const end = Date.parse(r.endDate || '');
    if (!Number.isFinite(end) || end <= now) return false;
    // Prefer contracts resolving in/near the window; far-dated only if near-certain.
    if (end > DEADLINE + 3 * 86400_000 && r.p < 0.99) return false;
    return true;
  }).map((r) => {
    const days = Math.max(0.5, (Date.parse(r.endDate) - now) / 86400_000);
    const yieldPerDay = ((1 - r.p) / r.p) / days;
    return { ...r, days, score: yieldPerDay * Math.pow(r.p, 8) };
  }).sort((a, b) => b.score - a.score);

  const picks = [], usedEvents = new Set(), themeCount = new Map();
  for (const c of cands) {
    if (picks.length >= MAX_PICKS) break;
    if (usedEvents.has(c.eventId)) continue;
    const theme = themeOf(c.name);
    if ((themeCount.get(theme) || 0) >= 3) continue;
    usedEvents.add(c.eventId);
    themeCount.set(theme, (themeCount.get(theme) || 0) + 1);
    picks.push(c);
  }
  // Weight by sqrt(1-p), capped per name, scaled to the gross target.
  const raw = picks.map((c) => Math.sqrt(1 - c.p));
  const rawSum = raw.reduce((a, b) => a + b, 0) || 1;
  let weights = raw.map((w) => Math.min(PER_NAME_CAP, Math.max(PER_NAME_FLOOR, grossTarget * w / rawSum)));
  const wSum = weights.reduce((a, b) => a + b, 0);
  if (wSum > grossTarget) weights = weights.map((w) => w * grossTarget / wSum);
  return picks.map((c, i) => ({ ...c, weight: weights[i] }));
}

async function placeOrder(state, fields) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...fields };
  saveState(state); // persist counter before sending: ids never reused
  const accepted = await api('POST', '/v1/orders', body);
  const record = { clientOrderId, ...fields, orderId: accepted.order?.id, status: accepted.order?.status, at: new Date().toISOString() };
  state.orders.push(record);
  saveState(state);
  log('order', record);
  return accepted;
}

async function positions() {
  const d = await api('GET', '/v1/positions');
  return (d.items || d.positions || []).filter((p) => Number(p.qty) > 0);
}

async function fillsSoFar() {
  try {
    const d = await api('GET', '/v1/fills?limit=200');
    const items = d.items || d.fills || [];
    return items.filter((f) => f.asset_class === 'prediction' || !f.asset_class).length;
  } catch (err) { log('fills_check_failed', { error: String(err.message || err) }); return null; }
}

async function buyPicks(state, picks, equity, label) {
  log('buy_plan', { label, equity, picks: picks.map((c) => ({ symbol: c.symbol, p: c.p, weight: Number(c.weight.toFixed(4)), endDate: c.endDate })) });
  for (const c of picks) {
    const limit = Math.min(0.999, c.p + 0.003);
    const qty = Math.max(5, Math.floor((equity * c.weight) / limit));
    try {
      await placeOrder(state, { symbol: c.symbol, side: 'buy', type: 'limit', qty: String(qty), limit_price: limit.toFixed(3) });
      state.entries[c.symbol] = { name: c.name, entryPrice: c.p, qty, at: new Date().toISOString() };
      saveState(state);
    } catch (err) { log('buy_failed', { symbol: c.symbol, error: String(err.message || err) }); }
    await sleep(1500);
  }
}

async function sellPosition(state, pos, priceRef, label, market = false) {
  const qty = Number(pos.qty);
  const fields = market
    ? { symbol: pos.symbol, side: 'sell', type: 'market', qty: qty.toFixed(2) }
    : { symbol: pos.symbol, side: 'sell', type: 'limit', qty: qty.toFixed(2),
        limit_price: Math.max(0.01, Math.min(0.999, priceRef - 0.015)).toFixed(3) };
  try {
    await placeOrder(state, fields);
    log('sold', { label, symbol: pos.symbol, qty, priceRef, market });
    delete state.entries[pos.symbol];
    saveState(state);
  } catch (err) { log('sell_failed', { label, symbol: pos.symbol, error: String(err.message || err) }); }
}

async function cycle(state) {
  const now = Date.now();
  const account = await api('GET', '/v1/account');
  const equity = Number(account.equity ?? account.cash ?? 100000);
  const held = await positions();
  const heldSymbols = new Set(held.map((p) => p.symbol));
  log('heartbeat', { equity, cash: account.cash, positions: held.length, fills: await fillsSoFar(),
    hoursToDeadline: Number(((DEADLINE - now) / 3600_000).toFixed(1)) });

  const rows = await scanUniverse(state);
  const rowBySymbol = new Map(rows.map((r) => [r.symbol, r]));

  if (now >= FLATTEN_FROM) {
    const market = now >= DEADLINE - 20 * 60_000;
    for (const pos of held) {
      const ref = rowBySymbol.get(pos.symbol)?.p ?? state.entries[pos.symbol]?.entryPrice ?? 0.9;
      await sellPosition(state, pos, ref, 'flatten', market);
      await sleep(1200);
    }
    const left = await positions();
    log('flatten_check', { positionsLeft: left.length, equity, fills: await fillsSoFar() });
    if (left.length === 0) state.flattenDone = true;
    saveState(state);
    return;
  }

  // Stop-loss / take-profit on held names (price = current favourite price
  // of that contract's side; entry stored the same side's price).
  for (const pos of held) {
    const entry = state.entries[pos.symbol];
    const row = rows.find((r) => r.name === entry?.name);
    if (!entry || !row) continue;
    const cur = pos.symbol.endsWith('_YES.POLYMARKET') ? row.yes : row.no;
    if (cur < 0.80 || cur < entry.entryPrice - 0.08) {
      await sellPosition(state, pos, cur, 'stop_loss'); await sleep(1200);
    } else if (cur >= 0.999) {
      await sellPosition(state, pos, cur, 'take_profit'); await sleep(1200);
    }
  }

  if (!state.built) {
    const picks = pickLadder(rows, heldSymbols, GROSS_TARGET, 0.90);
    await buyPicks(state, picks, equity, 'initial_build');
    state.built = true;
    state.lastTopupDate = new Date().toISOString().slice(0, 10);
    saveState(state);
    log('initial_build_done', { fills: await fillsSoFar(), positions: (await positions()).length });
    return;
  }

  // Daily top-up: restore gross after resolutions, keep fills above gate.
  const today = new Date().toISOString().slice(0, 10);
  if (state.lastTopupDate !== today && now < DEADLINE - 12 * 3600_000) {
    const heldNow = await positions();
    const grossNow = heldNow.reduce((a, p) => a + Number(p.qty) * (state.entries[p.symbol]?.entryPrice ?? 0.95), 0) / equity;
    const fills = await fillsSoFar();
    log('topup_check', { grossNow: Number(grossNow.toFixed(4)), fills });
    if (grossNow < TOPUP_GROSS) {
      const picks = pickLadder(rows, new Set(heldNow.map((p) => p.symbol)), TOPUP_GROSS - grossNow, 0.93);
      if (picks.length) await buyPicks(state, picks, equity, 'daily_topup');
    }
    if (fills !== null && fills < 12) {
      // Small clips on held near-certain names to clear the fills gate.
      for (const pos of heldNow.slice(0, 12 - fills)) {
        const row = rowBySymbol.get(pos.symbol);
        if (!row || row.p > 0.9985) continue;
        try {
          await placeOrder(state, { symbol: pos.symbol, side: 'buy', type: 'limit',
            qty: '300', limit_price: Math.min(0.999, row.p + 0.003).toFixed(3) });
        } catch (err) { log('clip_failed', { symbol: pos.symbol, error: String(err.message || err) }); }
        await sleep(1200);
      }
    }
    state.lastTopupDate = today;
    saveState(state);
    log('topup_done', { fills: await fillsSoFar() });
  }
}

async function main() {
  const state = loadState();
  log('start', { commit8: COMMIT8, pid: process.pid, resumedSeq: state.seq, built: state.built });
  while (Date.now() < DEADLINE) {
    try { await cycle(state); }
    catch (err) { log('cycle_error', { error: String(err.message || err) }); }
    if (state.flattenDone) break;
    await sleep(Date.now() >= FLATTEN_FROM ? 10 * 60_000 : 30 * 60_000);
  }
  const account = await api('GET', '/v1/account').catch(() => ({}));
  log('all_done', { equity: account.equity, cash: account.cash, fills: await fillsSoFar(), orders: state.orders.length });
}

main().catch((err) => { log('fatal', { error: String(err.message || err) }); process.exit(1); });
