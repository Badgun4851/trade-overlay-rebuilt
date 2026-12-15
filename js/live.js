/** Sign-in panel + LIVE YES bot. Real money. Disarmed on every page load. */
import { setTradingKey, verifyTradingKey, clearTradingKey, loadTradingKey, getTradingKeyInfo, orderV2 } from './kalshi.js?v=9';
import { orderSize, kalshiFeeCents, getTakeProfitCents, setTakeProfitCents, minExitForProfit } from './bot.js?v=3';

const HOLD = 3000, EXIT_HOLD = 500, MAX_GAP = 3000, LOCK_SECS = 240;
const STOP = 0.55, DAY_LOSS = 1000, KEY = 'kalshi_live_v1'; // stop at 45% loss; $10/day
let s = { pos: null, day: '', pnl: 0 };
try { Object.assign(s, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };
let armed = false, busy = false, low = null, lowAt = 0, winAt = 0, last = 0, tick = '';

const $ = id => (typeof document === 'undefined' ? null : document.getElementById(id));
const say = t => { const e = $('live-state'); if (e) e.textContent = `${armed ? 'LIVE ARMED' : 'Live off'} · ${t} · today ${(s.pnl / 100).toFixed(2)}$ · TP +${getTakeProfitCents()}¢`; };
const disarm = why => { armed = false; const b = $('live-arm'); if (b) b.textContent = 'Arm live bot'; say(why); };
const today = () => { const d = new Date().toDateString(); if (s.day !== d) { s.day = d; s.pnl = 0; save(); } };
export const arm = () => { armed = true; };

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
  if (!f.n) return say(`${why}: sell not filled, retrying`);
  s.pnl += f.n * (f.px - f.fee - p.costPerShare);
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
      if (bid > 0 && bid <= p.entry * STOP) {
        await sell(bid, Math.max(1, Math.floor(bid) - 3), 'stop');
      } else if (bid >= p.target) {
        if (!winAt) winAt = now;
        if (now - winAt >= EXIT_HOLD) await sell(bid, Math.floor(bid), 'target');
        else say(`at target (need ${p.target.toFixed(0)}¢, bid ${bid}¢)`);
      } else {
        winAt = 0;
        say(`holding ${p.n} @ ${p.entry.toFixed(0)}¢, sell >= ${p.target.toFixed(0)}¢`);
      }
      return;
    }
    if (s.pnl <= -DAY_LOSS) return disarm('daily loss limit hit');
    if (w.closeMs - now <= LOCK_SECS * 1000 || !(ask > 0)) { low = null; return say('no entry now'); }
    if (ask !== low) { low = ask; lowAt = now; }
    if (now - lowAt < HOLD) return say(`watching ${ask}¢`);
    const cents = Math.ceil(ask);
    const o = orderSize(500, cents); //  budget, real fee math
    if (!o.shares || o.target > 99) return say('price/target not workable');
    const f = await send({ ticker: w.ticker, side: 'bid', count: o.shares, cents });
    low = null; winAt = 0;
    if (!f.n) return say('buy not filled');
    // use actual fill + actual fee for the live position
    const entryFeePerShare = f.fee / f.n;
    const costPerShare = f.px + entryFeePerShare;
    const target = minExitForProfit(f.px, f.n, getTakeProfitCents());
    s.pos = { ticker: w.ticker, closeMs: w.closeMs, n: f.n, entry: f.px, costPerShare, target };
    save();
    say(`bought ${f.n} @ ${f.px.toFixed(0)}¢ (fee ${f.fee.toFixed(0)}¢ total) → sell >= ${target}¢`);
  } catch (e) {
    disarm(`ORDER ERROR, check Kalshi: ${e.hint || e.message}`);
  } finally { busy = false; }
}

function mount() {
  const at = $('bot-status');
  if (!at || $('live-box')) return;
  at.insertAdjacentHTML('afterend', `<details id="live-box" class="win-gap"><summary>Kalshi sign-in — live bot</summary>
    <input id="live-id" placeholder="API Key ID" autocomplete="off" style="width:100%">
    <textarea id="live-pem" rows="3" placeholder="Paste private key" autocomplete="off" style="width:100%"></textarea>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
      <button id="live-signin" type="button">Sign in</button>
      <button id="live-arm" type="button">Arm live bot</button>
      <button id="live-forget" type="button">Forget key</button>
    </div>
    <label style="display:block;margin-top:6px;font-size:11px;color:var(--text-secondary);">Take-profit (¢ above break-even)
      <input id="live-tp" type="number" min="1" max="99" step="1" value="" style="width:72px;margin-left:6px;">
    </label>
    <div id="live-state" style="margin-top:6px;font-size:11px;color:var(--text-secondary);">Live off — disarmed. Enter a profit target in cents (e.g. 40¢ profit means sell once net gain reaches 40¢/share).</div>
  </details>`);
  const syncTp = () => { const tp = $('live-tp'); if (tp) tp.value = String(getTakeProfitCents()); };
  $('live-signin').onclick = async () => {
    say('signing in…');
    try {
      const id = ($('live-id').value || '').trim();
      const pem = ($('live-pem').value || '').trim();
      await setTradingKey(id, pem);
      await verifyTradingKey();
      $('live-pem').value = '';
      say('signed in');
    } catch (e) { disarm(e.hint || e.message); }
  };
  $('live-arm').onclick = () => {
    if (armed) return disarm('disarmed');
    if (!getTradingKeyInfo().hasKey) return say('sign in first');
    if (prompt('REAL MONEY. Up to $5 per trade, $10 daily loss limit. Type LIVE to arm.') !== 'LIVE') return;
    armed = true; $('live-arm').textContent = 'Disarm';
    say(`armed — buys up to $5 of YES when ask holds 3s, sells at +${getTakeProfitCents()}¢ net or -45% stop`);
  };
  $('live-forget').onclick = () => { clearTradingKey(); disarm('key cleared'); };
  $('live-tp').onchange = (e) => { setTakeProfitCents(e.target.value); syncTp(); say(`profit target set to +${getTakeProfitCents()}¢ net`); };
  loadTradingKey().then(k => { if (k) say('key loaded'); });
  syncTp();
}
if (typeof document !== 'undefined') mount();

