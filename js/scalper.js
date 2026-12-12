/**
 * Scalp detection engine.
 *
 * BUY YES alert: YES% (mid) holds inside 25–30% and within a 2¢ range for 30s,
 * in the first 3 minutes of a 15m window.
 * Paper result: enter at the ask, exit at the bid (target 45¢+ or stop 20¢),
 * otherwise settle on the market's official result. P&L is after estimated fees.
 */

const DIP_MIN = 25;
const DIP_MAX = 30;
const DIP_WINDOW_MIN = 3;    // minutes after window open
const EXIT_MIN = 45;
const EXIT_MAX = 55;
const STOP_LOSS = 20;
const STABLE_MS = 30000;
const STABLE_RANGE = 2;      // cents
const MAX_GAP_MS = 5000;     // a longer gap (hidden tab, errors) restarts the count

const KEY = 'kalshi_scalp_signals_v3';  // fresh log; v2 results were unreliable
const MAX_SIGNALS = 200;

// Estimated Kalshi taker fee per contract, in cents
const fee = (p) => 7 * (p / 100) * (1 - p / 100);

let signals = load();
let activeWindow = null;     // {ticker, samples:[{t,p}], signaled}
let quote = null;            // latest {ticker, bid, ask, t}
let audio = null;
const alertCallbacks = [];
const lastSettleCheck = {};

// Browsers only allow sound after the user has touched the page
if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', () => {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      audio.resume();
    } catch {}
  });
}

function buzz() {
  try { navigator.vibrate?.([300, 100, 300]); } catch {}
  try {
    if (!audio) return;
    const osc = audio.createOscillator();
    osc.frequency.value = 880;
    osc.connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.5);
  } catch {}
}

function load() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(signals.slice(0, MAX_SIGNALS)));
  } catch {}
}

function close(s, price, status, sold) {
  s.status = status;
  s.exitPct = price;
  s.exitTime = Date.now();
  mark(s, price, sold);
}

function mark(s, price, sold) {
  s.multiplier = price / s.entryPct;
  s.pnlCents = (price - s.entryPct - fee(s.entryPct) - (sold ? fee(price) : 0)).toFixed(1);
}

export class Scalper {
  constructor() {
    this.enabled = true;
  }

  setEnabled(v) {
    this.enabled = !!v;
  }

  /** Call on every poll. Returns a new signal, or null. */
  tick(orderbook, windowInfo) {
    const now = Date.now();
    const mid = orderbook.yesPct();
    const bid = orderbook.bestYesBid;
    const ask = orderbook.bestYesAsk;
    quote = { ticker: windowInfo.ticker, bid, ask, t: now };

    if (!activeWindow || activeWindow.ticker !== windowInfo.ticker) {
      activeWindow = {
        ticker: windowInfo.ticker,
        samples: [],
        signaled: signals.some(s => s.ticker === windowInfo.ticker),
      };
    }

    const minutes = (now - windowInfo.startMs) / 60000;
    if (!this.enabled || activeWindow.signaled || minutes > DIP_WINDOW_MIN) return null;

    let samples = activeWindow.samples;
    const last = samples[samples.length - 1];
    if (mid == null || mid < DIP_MIN || mid > DIP_MAX || (last && now - last.t > MAX_GAP_MS)) {
      samples = [];
    }
    if (mid != null && mid >= DIP_MIN && mid <= DIP_MAX) samples.push({ t: now, p: mid });

    // Drop the oldest samples until what is left fits inside the range
    const range = () => Math.max(...samples.map(x => x.p)) - Math.min(...samples.map(x => x.p));
    while (samples.length && range() > STABLE_RANGE) samples.shift();
    activeWindow.samples = samples;

    if (!samples.length || now - samples[0].t < STABLE_MS || ask == null) return null;

    const signal = {
      id: now + Math.random(),
      ticker: windowInfo.ticker,
      closeMs: windowInfo.closeMs,
      type: 'BUY YES',
      entryPct: ask,
      entryTime: now,
      minutesIntoWindow: Math.round(minutes * 10) / 10,
      status: 'active',
      exitPct: null,
      exitTime: null,
      multiplier: null,
      pnlCents: null,
    };
    signals.unshift(signal);
    save();
    activeWindow.signaled = true;
    buzz();
    alertCallbacks.forEach(cb => cb(signal));
    return signal;
  }

  /** Update open signals. Each is priced only by its own market. */
  updateSignals() {
    const now = Date.now();
    const changed = [];

    for (const s of signals) {
      if (s.status !== 'active') continue;

      if (now >= s.closeMs) {
        this.settle(s);
      } else if (quote && quote.ticker === s.ticker && now - quote.t < MAX_GAP_MS && quote.bid != null) {
        if (quote.bid >= EXIT_MIN) close(s, quote.bid, 'hit-target', true);
        else if (quote.bid <= STOP_LOSS) close(s, quote.bid, 'stopped', true);
        else mark(s, quote.bid, true);
        changed.push(s);
      }
    }

    // Also redraw when a settlement arrived since the last call
    if (this.settled) { changed.push(...this.settled); this.settled = null; }
    if (changed.length) save();
    return changed;
  }

  async settle(s) {
    if (Date.now() - (lastSettleCheck[s.id] || 0) < 10000) return;
    lastSettleCheck[s.id] = Date.now();
    try {
      const res = await fetch(`/api/kalshi/markets/${encodeURIComponent(s.ticker)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const result = (await res.json())?.market?.result;
      if ((result !== 'yes' && result !== 'no') || s.status !== 'active') return;
      close(s, result === 'yes' ? 100 : 0, result === 'yes' ? 'hit-target' : 'stopped', false);
      (this.settled = this.settled || []).push(s);
    } catch {}
  }

  getSignals() {
    return signals;
  }

  clear() {
    signals = [];
    save();
  }

  onAlert(cb) {
    alertCallbacks.push(cb);
  }
}

export const scalpEngine = new Scalper();
export { DIP_MIN, DIP_MAX, DIP_WINDOW_MIN, EXIT_MIN, EXIT_MAX, STOP_LOSS, load as loadSignals, save as saveSignals };
