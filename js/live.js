/** LIVE bot engine + chart-side controls. Real money. Disarmed on every page load.
 *  Kalshi key sign-in lives here (graph/chart area) only.
 */
import { setTradingKey, verifyTradingKey, clearTradingKey, loadTradingKey, getTradingKeyInfo, orderV2 } from './kalshi.js?v=11';
import { kalshiFeeCents, getTakeProfitCents, setTakeProfitCents, minExitForProfit } from './bot.js?v=4';

const HOLD = 3000, EXIT_HOLD = 500, MAX_GAP = 3000, LOCK_SECS = 240;
const STOP = 0.55, KEY = 'kalshi_live_v1';
let s = { pos: null, day: '', pnl: 0, daySpent: 0 };
try { Object.assign(s, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };
let armed = false, busy = false, low = null, lowAt = 0, winAt = 0, last = 0, tick = '';
let lastLiveEntryAt = 0;
let limitsState = { bid: 5, day: 25 };

const $ = id => (typeof document === 'undefined' ? null : document.getElementById(id));
const today = () => { const d = new Date().toDateString(); if (s.day !== d) { s.day = d; s.pnl = 0; s.daySpent = 0; save(); } };
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

export function getLiveLimits() { today(); return { ...limitsState, daySpent: Number(s.daySpent || 0), pnl: Number(s.pnl || 0), armed, hasPos: !!(s.pos && s.pos.n > 0) }; }
export function isLiveArmed() { return armed; }
export function setLiveLimits(bid, dayMax) {
  limitsState.bid = Math.max(1, Math.min(500, num(bid, 5)));
  limitsState.day = Math.max(1, Math.min(5000, num(dayMax, 25)));
  try { localStorage.setItem('kalshi_live_limits_v1', JSON.stringify(limitsState)); } catch {}
  syncLimitInputs();
  return getLiveLimits();
}
export function loadLiveLimits() {
  try {
    const l = JSON.parse(localStorage.getItem('kalshi_live_limits_v1') || 'null');
    if (l) limitsState = { bid: Math.max(1, num(l.bid, 5)), day: Math.max(1, num(l.day, 25)) };
  } catch {}
  today();
  return getLiveLimits();
}
export function resetLiveLimits(bid, dayMax) {
  setLiveLimits(bid, dayMax);
  s.daySpent = 0; s.day = new Date().toDateString(); s.pnl = 0;
  armed = false; low = null; winAt = 0;
  save(); syncLimitInputs();
  return getLiveLimits();
}
export function armLive() { armed = true; say('armed'); return getLiveLimits(); }
export function disarmLive(reason) { armed = false; low = null; winAt = 0; say(reason || 'disarmed'); return getLiveLimits(); }

function syncLimitInputs() {
  const b = $('live-bid-max'); const d = $('live-day-max');
  if (b) b.value = String(limitsState.bid);
  if (d) d.value = String(limitsState.day);
}

const say = t => {
  const e = $('live-state'); if (!e) return;
  const rule = (typeof localStorage !== 'undefined' && localStorage.getItem('kalshi_active_rule_v1') === 'trade') ? 'Trade rule' : 'Scalp rule';
  const spent = Number(s.daySpent || 0).toFixed(2);
  e.textContent = `${armed ? 'LIVE ARMED' : 'Live off'} · ${rule} · ${t} · spent $${spent}/$${Number(limitsState.day).toFixed(2)} today · bid max $${Number(limitsState.bid).toFixed(2)} · TP +${getTakeProfitCents()}¢`;
  const b = $('live-arm'); if (b) b.textContent = armed ? 'Emergency shut off' : 'Arm live bot';
};

function orderSizeLocal(budgetCents, priceCents) {
  const px = Math.max(1, Math.ceil(Number(priceCents) || 0));
  const budget = Math.max(0, Math.floor(Number(budgetCents) || 0));
  let shares = Math.floor(budget / px);
  while (shares > 0 && (shares * px + kalshiFeeCents(px, shares)) > budget) shares--;
  if (shares <= 0) return { shares: 0, target: 999, cost: 0 };
  const target = minExitForProfit(px, shares, getTakeProfitCents());
  return { shares, target, cost: shares * px + kalshiFeeCents(px, shares) };
}

async function send(o) {
  const r = await orderV2(o);
  const n = Math.floor(parseFloat(r.fill_count) || 0);
  const px = r.average_fill_price != null ? parseFloat(r.average_fill_price) * 100 : o.cents;
  const fee = r.average_fee_paid != null ? parseFloat(r.average_fee_paid) * 100 : kalshiFeeCents(px, n);
  return { n, px, fee };
}

async function sell(bid, cents, why) {
  const p = s.pos;
  const f = await send({ ticker: p.ticker, side: 'ask', count: p.n, cents, reduceOnly: true });
  if (!f.n) return { ok: false, reason: `${why}: sell not filled, retrying` };
  s.pnl += f.n * (f.px - f.fee - p.costPerShare);
  p.n -= f.n;
  if (p.n <= 0) s.pos = null;
  save();
  return { ok: true, reason: `${why}: sold ${f.n} @ ${f.px.toFixed(0)}¢` };
}

export async function onLiveQuote(bid, ask, w, opts = {}) {
  const now = Date.now();
  const allowEntry = opts.allowEntry !== false;
  const ruleName = opts.ruleName || ((typeof localStorage !== 'undefined' && localStorage.getItem('kalshi_active_rule_v1') === 'trade') ? 'Trade rule' : 'Scalp rule');
  const signedIn = opts.signedIn !== false; // caller passes actual auth state
  if (now - last > MAX_GAP || (w && w.ticker !== tick)) { low = null; winAt = 0; }
  last = now; tick = w && w.ticker;
  today();
  if (busy) return { status: 'busy' };
  const p = s.pos;
  if (p && w && now >= p.closeMs) { s.pos = null; save(); armed = false; say('window ended with a position: check Kalshi'); return { status: 'disarmed' }; }
  if (!signedIn) { if (armed) { armed = false; } say('sign in to use live bot'); return { status: 'signed-out' }; }
    if (!armed) { say(p ? 'OPEN ' + p.n + ' @ ' + p.entry.toFixed(0) + 'c NOT MANAGED' : 'no position'); return { status: 'off' }; }
  if (p && w && p.ticker !== w.ticker) { say('position is in another market: check Kalshi'); return { status: 'hold' }; }
  busy = true;
  try {
    if (p) {
      if (ruleName === 'Trade rule') {
        winAt = 0;
        say('holding ' + p.n + ' @ ' + p.entry.toFixed(0) + 'c (settlement trade) until result (bid ' + (bid ?? '-') + 'c)');
        return { status: 'holding' };
      }
      if (bid > 0 && bid <= p.entry * STOP) {
        const r = await sell(bid, Math.max(1, Math.floor(bid) - 3), 'stop'); say(r.reason); return { status: 'stop' };
      } else if (bid >= p.target) {
        if (!winAt) winAt = now;
        if (now - winAt >= EXIT_HOLD) { const r = await sell(bid, Math.floor(bid), 'target'); say(r.reason); return { status: 'target' }; }
          say('at target (need ' + p.target.toFixed(0) + 'c, bid ' + bid + 'c)'); return { status: 'holding' };
      } else {
          winAt = 0; say('holding ' + p.n + ' @ ' + p.entry.toFixed(0) + 'c, sell >= ' + p.target.toFixed(0) + 'c'); return { status: 'holding' };
      }
    }
    if (Number(s.daySpent || 0) >= limitsState.day) { armed = false; say('daily max reached (reset limit to continue)'); return { status: 'disarmed' }; }
    if (!allowEntry) { low = null; say(`${ruleName}: no new entry now`); return { status: 'paused' }; }
    // Tactics library (v72): shape history that resolves DOWN blocks new YES buys.
    const pb = opts.patternBias || (() => { try { return JSON.parse(localStorage.getItem('kalshi_tactics_bias_v1') || '{}') || {}; } catch { return {}; } })();
    if (pb && pb.lean === -1 && (pb.confidence || 0) >= 0.6) {
      low = null;
      say(`${ruleName}: pattern bias NO (${pb.name || 'shape'} down ${Math.round((pb.confidence || 0) * 100)}%) - no new entry`);
      return { status: 'paused' };
    }
    if (!w || w.closeMs - now <= LOCK_SECS * 1000 || !(ask > 0)) { low = null; say('no entry now'); return { status: 'waiting' }; }
    if (ask !== low) { low = ask; lowAt = now; }
      if (now - lowAt < HOLD) { say('watching ' + ask + 'c'); return { status: 'watching' }; }
    const cents = Math.ceil(ask);
    const budget = Math.min(limitsState.bid * 100, Math.max(0, (limitsState.day - Number(s.daySpent || 0)) * 100));
    const o = orderSizeLocal(budget, cents);
    if (!o.shares || o.target > 99) { say('price/target not workable for current max'); return { status: 'waiting' }; }
    if (ruleName !== 'Trade rule' && lastLiveEntryAt && (now - lastLiveEntryAt) < 60000) {
      const left = Math.max(1, Math.ceil((60000 - (now - lastLiveEntryAt)) / 1000));
      low = null; winAt = 0;
      say('scalp rule: 1 trade/min limit (' + left + 's)');
      return { status: 'cooldown' };
    }
    const f = await send({ ticker: w.ticker, side: 'bid', count: o.shares, cents });
    low = null; winAt = 0;
    if (!f.n) { say('buy not filled'); return { status: 'waiting' }; }
    const entryFeePerShare = f.fee / f.n;
    const costPerShare = f.px + entryFeePerShare;
    const target = minExitForProfit(f.px, f.n, getTakeProfitCents());
    s.pos = { ticker: w.ticker, closeMs: w.closeMs, n: f.n, entry: f.px, costPerShare, target };
    s.daySpent = Number(s.daySpent || 0) + ((f.n * f.px + f.fee) / 100);
    lastLiveEntryAt = now;
    save();
      say('bought ' + f.n + ' @ ' + f.px.toFixed(0) + 'c (fee ' + f.fee.toFixed(0) + 'c) -> sell >= ' + target + 'c');
    return { status: 'bought' };
  } catch (e) {
    armed = false;
    say(`ORDER ERROR, check Kalshi: ${e.hint || e.message}`);
    return { status: 'error' };
  } finally { busy = false; }
}

function mount() {
  const at = $('bot-status');
  if (!at || $('live-box')) return;
  at.insertAdjacentHTML('afterend', `<details id="live-box" class="win-gap"><summary>Live bot</summary>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
      <button id="live-arm" type="button">Arm live bot</button>
      <button id="live-stop" type="button">Emergency shut off</button>
      <button id="live-reset-limit" type="button">Reset limit</button>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:flex-end;">
      <label style="font-size:11px;color:var(--text-secondary);">Max $ per bid
        <input id="live-bid-max" type="number" min="1" max="500" step="1" value="5" style="width:84px;margin-left:6px;">
      </label>
      <label style="font-size:11px;color:var(--text-secondary);">Max $ per day
        <input id="live-day-max" type="number" min="1" max="5000" step="1" value="25" style="width:90px;margin-left:6px;">
      </label>
      <label style="font-size:11px;color:var(--text-secondary);">Take-profit (cents)
        <input id="live-tp" type="number" min="1" max="99" step="1" value="" style="width:72px;margin-left:6px;">
      </label>
    </div>
    <div id="live-state" style="margin-top:6px;font-size:11px;color:var(--text-secondary);">Live off - disarmed. Uses stored Kalshi key. Follows selected Scalp/Trade rule when signed in.</div>
  </details>`);
  const syncTp = () => { const tp = $('live-tp'); if (tp) tp.value = String(getTakeProfitCents()); };
  loadLiveLimits(); syncLimitInputs(); syncTp();

  $('live-arm').onclick = async () => {
    if (armed) return disarmLive('emergency shut off / disarmed');
    const info = getTradingKeyInfo();
    if (!info.hasKey) {
      await loadTradingKey().catch(() => {});
    }
    if (!getTradingKeyInfo().hasKey) return say('no stored Kalshi key in this browser');
    const bid = num(($('live-bid-max')||{}).value, limitsState.bid);
    const day = num(($('live-day-max')||{}).value, limitsState.day);
    setLiveLimits(bid, day);
    if (prompt(`REAL MONEY. Max $${limitsState.bid} per bid, $${limitsState.day} per day. Type ARM to arm.`) !== 'ARM') return;
    armLive();
  };
  $('live-stop').onclick = () => disarmLive('emergency shut off');
  $('live-reset-limit').onclick = () => {
    const bid = prompt('Max $ per bid (per trade):', String(limitsState.bid)); if (bid == null) return;
    const day = prompt('Max $ to bid for the day:', String(limitsState.day)); if (day == null) return;
    resetLiveLimits(num(bid, 5), num(day, 25));
    say('limit reset - review inputs, then arm when ready');
  };
  const tp = $('live-tp'); if (tp) tp.onchange = (e) => { setTakeProfitCents(e.target.value); syncTp(); say('profit target set to +' + getTakeProfitCents() + 'c net'); };
  $('live-bid-max').onchange = (e) => { setLiveLimits(e.target.value, limitsState.day); say(armed ? 'armed' : 'limits updated'); };
  $('live-day-max').onchange = (e) => { setLiveLimits(limitsState.bid, e.target.value); say(armed ? 'armed' : 'limits updated'); };

  loadTradingKey().then(k => { if (k) say('key loaded'); else say('no stored key'); }).catch(() => say('no stored key'));
}
if (typeof document !== 'undefined') mount();
