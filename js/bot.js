/**
 * PAPER-ONLY bot (YES side). Never places a real order.
 * Buy: ask unchanged for 3s. Sell: bid reaches the profit target for 500ms.
 * Fees match Kalshi's schedule cent-for-cent: ceil(0.07 * shares * P * (1-P)), P in dollars.
 * Unsold shares settle at 100 or 0 on Kalshi's official result.
 */
export const MIN_BET = 100;      // cents budget floor
export const MAX_BET = 500;      // cents budget cap
export const MIN_PROFIT_CENTS = 5; // default: take at least +5c/share after fees
const ENTRY_HOLD = 3000, EXIT_HOLD = 500, MAX_GAP = 3000, NO_ENTRY_SECS = 240;
const START = 2000; // $20 paper balance
const KEY = 'kalshi_bot_v1';
const PATTERN_BIAS_KEY = 'kalshi_tactics_bias_v1';

let s = { cash: START, pos: null, trades: [], takeProfitCents: MIN_PROFIT_CENTS, lastEntryAt: 0 };
try { Object.assign(s, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
if (!Number.isFinite(s.takeProfitCents) || s.takeProfitCents < 1) s.takeProfitCents = MIN_PROFIT_CENTS;
if (!Number.isFinite(s.lastEntryAt)) s.lastEntryAt = 0;
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };

let low = null, lowSince = 0, profitSince = 0, lastTick = 0, ticker = null;
let settling = false, lastSettle = 0;
export function getLastPaperEntryAt() { return Number(s.lastEntryAt) || 0; }
export function hasPaperPos() { return !!(s && s.pos); }

// Tactics library (v72): read the shape bias written by js/tactics.js. An
// explicit opts.patternBias from the app wins; otherwise use the stored one.
function readPatternBias() {
  try { return JSON.parse(localStorage.getItem(PATTERN_BIAS_KEY) || '{}') || {}; } catch { return {}; }
}

// Kalshi fee in cents: ceil(0.07 * n * P * (1-P)), P = price in dollars.
export function kalshiFeeCents(priceCents, shares = 1) {
  const p = Math.max(0, Math.min(100, Number(priceCents) || 0)) / 100;
  const n = Math.max(0, Math.floor(Number(shares) || 0));
  return Math.ceil(0.07 * n * p * (1 - p) * 100);
}

export function getTakeProfitCents() {
  return Math.max(1, Math.round(Number(s.takeProfitCents) || MIN_PROFIT_CENTS));
}

export function setTakeProfitCents(cents) {
  const v = Math.round(Number(cents));
  if (Number.isFinite(v) && v >= 1 && v <= 99) {
    s.takeProfitCents = v;
    save();
  }
  return s.takeProfitCents;
}

// Smallest exit price (cents) that nets >= wantCents per share after exit fee.
export function minExitForProfit(entryCents, shares, wantCents = getTakeProfitCents()) {
  const n = Math.max(1, Math.floor(Number(shares) || 1));
  const entryFee = kalshiFeeCents(entryCents, n);
  const cost = Math.round(Number(entryCents) || 0) * n + entryFee;
  const want = Math.max(1, Math.round(Number(wantCents) || MIN_PROFIT_CENTS));
  for (let px = Math.ceil(Number(entryCents) || 1); px <= 99; px++) {
    const net = px * n - kalshiFeeCents(px, n) - cost;
    if (net >= want * n) return px;
  }
  return 99;
}

export function orderSize(balance, priceCents, rand = Math.random, wantCents = getTakeProfitCents()) {
  const px = Math.round(Number(priceCents) || 0);
  const budget = Math.min(MIN_BET + Math.floor(rand() * (MAX_BET - MIN_BET + 1)), Math.floor(Number(balance) || 0));
  let shares = 0;
  // grow shares until the all-in cost (price + entry fee) no longer fits budget
  for (let n = 1; n <= 10000; n++) {
    const cost = px * n + kalshiFeeCents(px, n);
    if (cost > budget) break;
    shares = n;
  }
  const cost = shares * px + kalshiFeeCents(px, shares);
  const target = minExitForProfit(px, shares || 1, wantCents);
  return { shares, cost, target, entryFee: kalshiFeeCents(px, shares), wantCents: Math.max(1, Math.round(wantCents)) };
}

function close(exitCents, feeCents, how) {
  const p = s.pos;
  const exitPx = Math.round(Number(exitCents) || 0);
  const proceeds = p.shares * exitPx - (Number(feeCents) || 0);
  s.cash += proceeds;
  s.trades.unshift({ t: Date.now(), ticker: p.ticker, shares: p.shares, entry: p.entry, exit: exitPx, how, net: proceeds - p.cost, tradeType: p.tradeType || 'scalp' });
  s.trades = s.trades.slice(0, 500);
  s.pos = null;
  profitSince = 0;
  save();
}

async function settle() {
  const p = s.pos;
  if (!p || settling || Date.now() < p.closeMs + 5000 || Date.now() - lastSettle < 10000) return;
  settling = true;
  lastSettle = Date.now();
  try {
    const res = await fetch(`/api/kalshi/markets/${encodeURIComponent(p.ticker)}`, { cache: 'no-store' });
    const result = res.ok ? (await res.json())?.market?.result : null;
    // settlement pays out at 100 or 0; no trading fee on settlement
    if (s.pos === p && (result === 'yes' || result === 'no')) close(result === 'yes' ? 100 : 0, 0, 'settled');
  } catch {} finally { settling = false; }
}

function render(state) {
  const el = typeof document !== 'undefined' && document.getElementById('bot-status');
  if (!el) return;
  const wins = s.trades.filter(x => x.net > 0).length;
  const net = s.trades.reduce((a, x) => a + x.net, 0);
  el.textContent = `Paper bot: ${state} | ${wins}W/${s.trades.length - wins}L | net ${net < 0 ? '-' : '+'}$${(Math.abs(net) / 100).toFixed(2)} | cash $${(s.cash / 100).toFixed(2)} | TP +${getTakeProfitCents()}c`;
}

export function onQuote(bid, ask, windowInfo, opts = {}) {
  const now = Date.now();
  if (now - lastTick > MAX_GAP || windowInfo.ticker !== ticker) { low = null; profitSince = 0; }
  lastTick = now;
  ticker = windowInfo.ticker;
  if (s.pos) {
    if (s.pos.ticker !== ticker) { render(`holding ${s.pos.shares} @ ${s.pos.entry}c (${s.pos.tradeType || 'scalp'} trade)`); return settle(); }
    if (now >= s.pos.closeMs) { render('waiting for result'); return settle(); }
    const p = s.pos;
    const holdToSettlement = !!(opts.holdToSettlement || p.holdToSettlement || p.tradeType === 'settlement');
    // Settlement trade: hold to official result (no early scalp sell). Still show P/L.
    if (!holdToSettlement && bid != null && bid >= p.target) {
      if (!profitSince) profitSince = now;
      else if (now - profitSince >= EXIT_HOLD) {
        close(bid, kalshiFeeCents(bid, p.shares), 'sold');
        low = null;
        return render('sold (scalp trade)');
      }
    } else profitSince = 0;
    const exitFee = bid != null ? kalshiFeeCents(bid, p.shares) : 0;
    const unreal = bid != null ? (bid * p.shares - exitFee - p.cost) : 0;
    const label = holdToSettlement ? 'settlement trade' : (p.tradeType || 'scalp') + ' trade';
    if (holdToSettlement) return render(`holding ${p.shares} @ ${p.entry}c (${label}) until settlement (now ${bid ?? '-'}c, P/L ${unreal}c)`);
    return render(`holding ${p.shares} @ ${p.entry}c (${label}), sell >= ${p.target}c (now ${bid ?? '-'}c, P/L ${unreal}c)`);
  }
  profitSince = 0;
  const secsLeft = (windowInfo.closeMs - now) / 1000;
  if (opts.noEntry) {
    low = null;
    return render(String(opts.noEntry));
  }
  if (opts.cooldownUntil && now < opts.cooldownUntil) {
    low = null;
    const left = Math.max(1, Math.ceil((opts.cooldownUntil - now) / 1000));
    return render(`cooldown ${left}s - waiting before next scalp entry.`);
  }
  if (secsLeft <= NO_ENTRY_SECS || !(ask > 0) || ask > 99) { low = null; return render(secsLeft <= NO_ENTRY_SECS ? 'no entry (last 4m)' : 'no ask'); }

  // Tactics bias: a shape that historically resolves DOWN pauses YES entries.
  const pb = opts.patternBias || readPatternBias();
  if (pb && pb.lean === -1 && (pb.confidence || 0) >= 0.6) {
    low = null;
    return render(`pattern bias: NO (${pb.name || 'shape'} leans down ${Math.round((pb.confidence || 0) * 100)}%) - skipping scalp entry`);
  }

  if (ask !== low) { low = ask; lowSince = now; }
  if (now - lowSince < ENTRY_HOLD) return render(`watching ask ${ask}c`);
  const o = orderSize(s.cash, low);
  if (o.shares <= 0) return render('cash too low');
  if (o.target > 99) return render('profit target unreachable');
  const lastEntryAt = Number(s.lastEntryAt) || 0;
  const tradeType = opts.tradeType || 'scalp';
  if (tradeType !== 'settlement' && lastEntryAt && (now - lastEntryAt) < 60000) {
    const left = Math.max(1, Math.ceil((60000 - (now - lastEntryAt)) / 1000));
    low = null;
    return render('scalp rule: 1 trade/min limit (' + left + 's)');
  }
  s.cash -= o.cost;
  s.lastEntryAt = now;
  s.pos = { ticker, closeMs: windowInfo.closeMs, shares: o.shares, entry: low, cost: o.cost, target: o.target, entryFee: o.entryFee, tradeType: tradeType === 'settlement' ? 'settlement' : 'scalp', holdToSettlement: !!opts.holdToSettlement };
  low = null;
  save();
  const label = s.pos.tradeType === 'settlement' ? 'settlement trade' : 'scalp trade';
  render(`bought ${o.shares} @ ${s.pos.entry}c (fee ${o.entryFee}c) as ${label} -> sell >= ${o.target}c`);
}
