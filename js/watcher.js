/**
 * 15-second MAJOR move watcher. UNTESTED RULE: it scores itself so you can judge it.
 *
 * Major move = YES mid rises (spike) or falls (drop) 10c or more within 15s.
 * The call updates live on spot ticks. It shows SPIKE or DROP only when spot moved
 * 3bp or more over the last 5s in a mostly one-way path.
 * A call is scored once when it starts. "base" = how often that move happens anyway.
 */
const HORIZON = 15000, EVERY = 5000, LOOK = 5000, MAX_GAP = 3000, REDRAW = 200;
const MOVE_CENTS = 10, MIN_MOVE_BP = 3, MIN_ONE_WAY = 0.6;
const KEY = 'kalshi_watch15_v2';

const blank = () => ({ calls: 0, hits: 0, moves: 0 });
let stats = { checks: 0, spike: blank(), drop: blank() };
try { Object.assign(stats, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
let ticker = null, ticks = [], pending = [], mid = null, secs = 0;
let lastBook = 0, lastCheck = 0, lastDraw = 0, call = null, live = null;
const lastCall = { spike: -1e9, drop: -1e9 };

// performance.now() is monotonic; browsers round it to a few microseconds or more
const clock = () => performance.now();

export function onSpot(price) {
  const t = clock();
  ticks.push({ t, p: price });
  while (ticks.length && t - ticks[0].t > LOOK + 1000) ticks.shift();
  if (t - lastDraw >= REDRAW) update(t);
}

export function read(list, t) {
  const w = list.filter(x => t - x.t <= LOOK);
  if (w.length < 5 || t - w[w.length - 1].t > MAX_GAP) return null;
  let path = 0;
  for (let i = 1; i < w.length; i++) path += Math.abs(w[i].p - w[i - 1].p);
  const net = w[w.length - 1].p - w[0].p;
  const moveBp = (net / w[0].p) * 1e4;
  const oneWay = path ? Math.abs(net) / path : 0;
  const major = Math.abs(moveBp) >= MIN_MOVE_BP && oneWay >= MIN_ONE_WAY;
  return { dir: major ? (net > 0 ? 'spike' : 'drop') : null, moveBp, oneWay, n: w.length };
}

function show(text, title) {
  const el = typeof document !== 'undefined' && document.getElementById('watch15');
  if (!el) return;
  el.textContent = text;
  if (title) el.title = title;
}

const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');
const line = d => `${d} ${stats[d].hits}/${stats[d].calls} (base ${pct(stats[d].moves, stats.checks)})`;

function update(t) {
  lastDraw = t;
  const fresh = mid != null && t - lastBook <= MAX_GAP && secs > 16;
  live = fresh ? read(ticks, t) : null;
  let dir = live && live.dir;
  // no call when YES has no room to make the move
  if ((dir === 'spike' && mid > 90) || (dir === 'drop' && mid < 10)) dir = null;
  if (dir && dir !== call && t - lastCall[dir] >= HORIZON) {
    lastCall[dir] = t;
    pending.push({ t, mid, dir, hit: false });
  }
  call = dir;
  const now = !live ? 'waiting' : dir ? `MAJOR ${dir.toUpperCase()}` : 'no major move';
  show(`Next 15s: ${now} · hits: ${line('spike')}, ${line('drop')}`,
    live ? `Spot ${live.moveBp.toFixed(2)}bp over 5s, one-way ${live.oneWay.toFixed(2)}, ${live.n} ticks` : '');
  holdUpdate(t, fresh);
}

// ---- Hold advice. UNTESTED. A flip = spot crosses the target within 15s. ----
const HOLD_KEY = 'kalshi_holds_v1', HOLD_MAX = 100;
let holdData = { rows: [], checks: 0, crossed: 0 };
try { Object.assign(holdData, JSON.parse(localStorage.getItem(HOLD_KEY) || '{}')); } catch {}
let target = null, hold = null, probes = [], note = '', noteUntil = 0, done = () => {};

export const getHolds = () => ({ rows: holdData.rows, checks: holdData.checks, crossed: holdData.crossed });
export function onHoldDone(fn) { done = fn; }
const saveHolds = () => { try { localStorage.setItem(HOLD_KEY, JSON.stringify(holdData)); } catch {} };

function holdUpdate(t, fresh) {
  const spot = ticks.length ? ticks[ticks.length - 1].p : null;
  const gap = fresh && spot != null && target != null ? spot - target : null;
  if (gap == null) { hold = null; probes = []; return holdShow('Hold: waiting'); }

  // base rate: how often spot crosses the target within 15s anyway
  probes = probes.filter(c => {
    if ((gap >= 0) !== c.above) c.crossed = true;
    if (t - c.t < HORIZON) return true;
    holdData.checks++; if (c.crossed) holdData.crossed++;
    saveHolds(); return false;
  });
  if (secs > 16 && (!probes.length || t - probes[probes.length - 1].t >= EVERY)) probes.push({ t, above: gap >= 0 });

  if (hold) {
    if ((gap >= 0) !== hold.above) hold.flipped = true;
    if (hold.flipped || t - hold.t >= HORIZON) {
      holdData.rows.unshift({ t: hold.at, ticker, side: hold.side, kind: hold.kind, gap: +hold.gap.toFixed(2), yes: hold.yes, secsLeft: hold.secs, flipped: hold.flipped });
      holdData.rows = holdData.rows.slice(0, HOLD_MAX);
      saveHolds();
      note = hold.flipped ? `Flipped to ${hold.side}` : 'No flip: use your stop';
      noteUntil = t + 5000; hold = null; done();
    }
  } else if (secs > 16 && t >= noteUntil && live && live.dir) {
    const side = live.dir === 'spike' ? 'YES' : 'NO';
    const toward = side === 'YES' ? gap < 0 : gap >= 0;
    const reach = Math.abs(live.moveBp) / 1e4 * spot; // dollars moved in the last 5s
    const kind = reach * 3 >= Math.abs(gap) ? 'target' : reach * 6 >= Math.abs(gap) ? 'wait' : null;
    if (toward && kind) hold = { t, at: Date.now(), side, kind, gap, above: gap >= 0, yes: mid, secs: Math.round(secs), flipped: false };
  }

  if (hold) {
    const left = Math.ceil((HORIZON - (t - hold.t)) / 1000);
    const against = live && live.dir && live.dir !== (hold.side === 'YES' ? 'spike' : 'drop');
    holdShow(against ? 'Move reversed: use your stop'
      : hold.kind === 'target' ? `HOLD ${hold.side}: on course to flip at target (${left}s)`
      : `HOLD ${hold.side} up to ${left}s: possible flip`);
  } else {
    holdShow(t < noteUntil ? note : 'No flip signal');
  }
}

function holdShow(text) {
  const el = typeof document !== 'undefined' && document.getElementById('hold15');
  if (!el) return;
  const n = holdData.rows.length, y = holdData.rows.filter(r => r.flipped).length;
  el.textContent = `${text} · flipped ${y}/${n} (base ${pct(holdData.crossed, holdData.checks)})`;
}

/** Call on every orderbook poll. */
export function onBook(id, price, secsLeft, strike) {
  const t = clock();
  if (id !== ticker) {                       // new window or symbol: drop everything
    hold = null; probes = []; noteUntil = 0;
    ticker = id; ticks = []; pending = []; call = null; lastBook = 0; lastCheck = 0;
    lastCall.spike = lastCall.drop = -1e9;
  }
  if (lastBook && t - lastBook > MAX_GAP) { pending = []; ticks = []; } // hidden tab or feed gap
  lastBook = t; mid = price; secs = secsLeft; target = strike ?? null;
  if (mid == null) { pending = []; return update(t); }

  pending = pending.filter(c => {
    if (t - c.t <= HORIZON) {
      if (mid - c.mid >= MOVE_CENTS) c.up = true;
      if (c.mid - mid >= MOVE_CENTS) c.down = true;
    }
    if (t - c.t < HORIZON) return true;
    if (c.dir) {                             // a call
      stats[c.dir].calls++;
      if (c.dir === 'spike' ? c.up : c.down) stats[c.dir].hits++;
    } else {                                 // a routine check, for the base rates
      stats.checks++;
      if (c.up) stats.spike.moves++;
      if (c.down) stats.drop.moves++;
    }
    try { localStorage.setItem(KEY, JSON.stringify(stats)); } catch {}
    return false;
  });

  if (secsLeft > 16 && (!lastCheck || t - lastCheck >= EVERY)) {
    lastCheck = t;
    pending.push({ t, mid });
  }
  update(t);
}
