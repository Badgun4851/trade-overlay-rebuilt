/** Sign-in panel + LIVE YES bot. Real money. Disarmed on every page load. */
import { setTradingKey, verifyTradingKey, clearTradingKey, loadTradingKey, getTradingKeyInfo, orderV2 } from './kalshi.js?v=9';
import { orderSize } from './bot.js?v=1';

const HOLD = 3000, EXIT_HOLD = 500, MAX_GAP = 3000, LOCK_SECS = 240;
const STOP = 0.55, DAY_LOSS = 1000, KEY = 'kalshi_live_v1'; // stop at 45% loss; $10/day
let s = { pos: null, day: '', pnl: 0 };
try { Object.assign(s, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };
let armed = false, busy = false, low = null, lowAt = 0, winAt = 0, last = 0, tick = '';

const $ = id => (typeof document === 'undefined' ? null : document.getElementById(id));
const say = t => { const e = $('live-state'); if (e) e.textContent = `${armed ? 'LIVE ARMED' : 'Live off'} · ${t} · today ${(s.pnl / 100).toFixed(2)}$`; };
const disarm = why => { armed = false; const b = $('live-arm'); if (b) b.textContent = 'Arm live bot'; say(why); };
const today = () => { const d = new Date().toDateString(); if (s.day !== d) { s.day = d; s.pnl = 0; save(); } };
export const arm = () => { armed = true; };

async function send(o) {
  const r = await orderV2(o);
  const n = Math.floor(parseFloat(r.fill_count) || 0);
  const px = r.average_fill_price != null ? parseFloat(r.average_fill_price) * 100 : o.cents;
  const fee = r.average_fee_paid != null ? parseFloat(r.average_fee_paid) * 100 : 2;
  return { n, px, fee };
}

async function sell(bid, cents, why) {
  const p = s.pos;
  const f = await send({ ticker: p.ticker, side: 'ask', count: p.n, cents, reduceOnly: true });
  if (!f.n) return say(`${why}: sell not filled, retrying`);
  s.pnl += f.n * (f.px - f.fee - p.cost);
  p.n -= f.n;
  if (p.n <= 0) s.pos = null;
  save();
  say(`${why}: sold ${f.n} @ ${f.px.toFixed(0)}¢`);
}

export async function onLiveQuote(bid, ask, w) {
  const now = Date.now();
  if (now - last > MAX_GAP || w.ticker !== tick) { low = null; winAt = 0; }
  last = now; tick = w.ticker;
  today();
  if (busy) return;
  const p = s.pos;
  if (p && now >= p.closeMs) { s.pos = null; save(); return disarm('window ended with a position: check Kalshi'); }
  if (!armed) return say(p ? `OPEN ${p.n} @ ${p.entry.toFixed(0)}¢ NOT MANAGED` : 'no position');
  if (p && p.ticker !== w.ticker) return say('position is in another market: check Kalshi');
  busy = true;
  try {
    if (p) {
      if (bid > 0 && bid <= p.entry * STOP) await sell(bid, Math.max(1, Math.floor(bid) - 3), 'stop');
      else if (bid >= p.target) {
        if (!winAt) winAt = now;
        if (now - winAt >= EXIT_HOLD) await sell(bid, Math.floor(bid), 'target'); else say('at target');
      } else { winAt = 0; say(`holding ${p.n} @ ${p.entry.toFixed(0)}¢, sell ≥${p.target.toFixed(0)}¢`); }
      return;
    }
    if (s.pnl <= -DAY_LOSS) return disarm('daily loss limit hit');
    if (w.closeMs - now <= LOCK_SECS * 1000 || !(ask > 0)) { low = null; return say('no entry now'); }
    if (ask !== low) { low = ask; lowAt = now; }
    if (now - lowAt < HOLD) return say(`watching ${ask}¢`);
    const cents = Math.ceil(ask);
    const o = orderSize(500, cents);
    if (!o.shares || o.target > 99) return say('price too high');
    const f = await send({ ticker: w.ticker, side: 'bid', count: o.shares, cents });
    low = null; winAt = 0;
    if (!f.n) return say('buy not filled');
    s.pos = { ticker: w.ticker, closeMs: w.closeMs, n: f.n, entry: f.px, cost: f.px + f.fee, target: f.px + 5 };
    save();
    say(`bought ${f.n} @ ${f.px.toFixed(0)}¢`);
  } catch (e) {
    disarm(`ORDER ERROR, check Kalshi: ${e.hint || e.message}`);
  } finally { busy = false; }
}

function mount() {
  const at = $('bot-status');
  if (!at || $('live-box')) return;
  at.insertAdjacentHTML('afterend', `<details id="live-box" class="win-gap"><summary>Kalshi sign-in · live bot</summary>
    <input id="live-id" placeholder="API Key ID" autocomplete="off" style="width:100%">
    <textarea id="live-pem" rows="3" placeholder="Paste private key" autocomplete="off" style="width:100%"></textarea>
    <label><input type="checkbox" id="live-keep"> Stay signed in on this device</label><br>
    <button id="live-in">Sign in</button> <button id="live-out">Sign out</button> <button id="live-arm">Arm live bot</button>
    <div id="live-who">Not signed in</div></details><div id="live-state" class="win-gap">Live off</div>`);
  const who = t => { $('live-who').textContent = t; };
  const check = async () => {
    const b = await verifyTradingKey();
    who(`Signed in · balance $${(b.balance / 100).toFixed(2)}`);
  };
  $('live-in').onclick = async () => {
    try {
      await setTradingKey($('live-id').value, $('live-pem').value);
      if (!$('live-keep').checked) localStorage.removeItem('kalshi_trade_key_v1');
      $('live-pem').value = '';
      await check();
    } catch (e) { clearTradingKey(); who(`Sign-in failed: ${e.hint || e.message}`); }
  };
  $('live-out').onclick = () => { clearTradingKey(); disarm('signed out'); who('Not signed in'); };
  $('live-arm').onclick = () => {
    if (armed) return disarm('stopped by you');
    if (!getTradingKeyInfo().hasKey) return who('Sign in first');
    if (prompt('REAL MONEY. Up to $5 per trade, $10 daily loss limit. Type LIVE to arm.') !== 'LIVE') return;
    arm();
    $('live-arm').textContent = 'Stop live bot';
    say('armed');
  };
  loadTradingKey().then(k => k && check()).catch(e => who(`Saved key failed: ${e.hint || e.message}`));
}
if (typeof document !== 'undefined') mount();
