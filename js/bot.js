/**
 * PAPER-ONLY port of KalshiScalper (YES side). It never places a real order.
 * Buy: ask unchanged for 3s. Sell: bid at or above ask+5c for 500ms.
 * Unsold shares settle at 100 or 0 on Kalshi's official result.
 * Added: no entry in the last 4 minutes, one position at a time, paper balance.
 */
const FEE = 2, MIN_BET = 100, MAX_BET = 500, MIN_PROFIT = 1;
const ENTRY_HOLD = 3000, EXIT_HOLD = 500, MAX_GAP = 3000, NO_ENTRY_SECS = 240;
const START = 2000; // $20 paper balance
const KEY = 'kalshi_bot_v1';

let s = { cash: START, pos: null, trades: [] };
try { Object.assign(s, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };

let low = null, lowSince = 0, profitSince = 0, lastTick = 0, ticker = null;
let settling = false, lastSettle = 0;

export function orderSize(balance, price, rand = Math.random) {
  const budget = Math.min(MIN_BET + Math.floor(rand() * (MAX_BET - MIN_BET + 1)), balance);
  const shares = Math.floor(budget / (price + FEE));
  return { shares, cost: shares * (price + FEE), target: price + FEE * 2 + MIN_PROFIT };
}

function close(exit, fee, how) {
  const p = s.pos;
  const proceeds = p.shares * (exit - fee);
  s.cash += proceeds;
  s.trades.unshift({ t: Date.now(), ticker: p.ticker, shares: p.shares, entry: p.entry, exit, how, net: proceeds - p.cost });
  s.trades = s.trades.slice(0, 500);
  s.pos = null;
  profitSince = 0;
  save();
}

// A position left over from a finished window waits for the official result
async function settle() {
  const p = s.pos;
  if (!p || settling || Date.now() < p.closeMs + 5000 || Date.now() - lastSettle < 10000) return;
  settling = true;
  lastSettle = Date.now();
  try {
    const res = await fetch(`/api/kalshi/markets/${encodeURIComponent(p.ticker)}`, { cache: 'no-store' });
    const result = res.ok ? (await res.json())?.market?.result : null;
    if (s.pos === p && (result === 'yes' || result === 'no')) close(result === 'yes' ? 100 : 0, 0, 'settled');
  } catch {} finally { settling = false; }
}

function render(state) {
  const el = typeof document !== 'undefined' && document.getElementById('bot-status');
  if (!el) return;
  const wins = s.trades.filter(x => x.net > 0).length;
  const net = s.trades.reduce((a, x) => a + x.net, 0);
  el.textContent = `Paper bot: ${state} · ${wins}W/${s.trades.length - wins}L · net ${net < 0 ? '−' : '+'}$${(Math.abs(net) / 100).toFixed(2)} · cash $${(s.cash / 100).toFixed(2)}`;
}

export function onQuote(bid, ask, windowInfo) {
  const now = Date.now();
  if (now - lastTick > MAX_GAP || windowInfo.ticker !== ticker) { low = null; profitSince = 0; }
  lastTick = now;
  ticker = windowInfo.ticker;
  settle();

  const p = s.pos;
  if (p) {
    if (p.ticker !== ticker || now >= p.closeMs) return render('awaiting settlement');
    if (bid != null && bid >= p.target) {
      if (!profitSince) profitSince = now;
      else if (now - profitSince >= EXIT_HOLD) { close(bid, FEE, 'sold'); low = null; return render('sold'); }
    } else profitSince = 0;
    return render(`holding ${p.shares} @ ${p.entry}¢, sell ≥${p.target}¢`);
  }

  if (windowInfo.closeMs - now <= NO_ENTRY_SECS * 1000) return render('locked (last 4 min)');
  if (!(ask > 0)) { low = null; return render('no ask'); }
  if (ask !== low) { low = ask; lowSince = now; }
  if (now - lowSince < ENTRY_HOLD) return render(`watching ${ask}¢`);
  const o = orderSize(s.cash, low);
  if (o.target > 99) return render('price too high');
  if (o.shares < 1) return render('not enough paper cash');
  s.cash -= o.cost;
  s.pos = { ticker, closeMs: windowInfo.closeMs, shares: o.shares, entry: low, cost: o.cost, target: o.target };
  save();
  render(`bought ${o.shares} @ ${low}¢`);
}
