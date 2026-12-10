/**
 * Scalp detection engine.
 *
 * Watches Kalshi YES% within a 15-minute window. Flags a "double dip" scalp
 * setup when YES% drops to 25–30% inside the first 3 minutes of the window.
 *
 * Logic:
 *   - Record YES% snapshots every few seconds
 *   - If yesPct enters [25, 30] within first 3 minutes → BUY YES scalp signal
 *   - Track multiplier from signal price to current price
 *   - Exit zone: 45–55% (mean reversion) or stop at 20%
 */

const DIP_MIN = 25;
const DIP_MAX = 30;
const DIP_WINDOW_MIN = 3;   // minutes after window open
const EXIT_MIN = 45;
const EXIT_MAX = 55;
const STOP_LOSS = 20;

const KEY = 'kalshi_scalp_signals_v2';
const MAX_SIGNALS = 200;

let signals = load();
let activeWindow = null;    // {ticker, startMs, closeMs, snapshots:[]}
let alertCallbacks = [];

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

export class Scalper {
  constructor() {
    this.enabled = true;
    this.onSignal = null;
  }

  setEnabled(v) {
    this.enabled = !!v;
  }

  /**
   * Call every few seconds with the current Kalshi orderbook.
   * Returns a signal object if a new scalp setup is detected, else null.
   */
  tick(orderbook, windowInfo) {
    if (!this.enabled) return null;

    const yesPct = orderbook.yesPct();
    if (yesPct == null) return null;

    const now = Date.now();

    // Detect new window
    if (!activeWindow ||
        activeWindow.ticker !== windowInfo.ticker ||
        activeWindow.closeMs !== windowInfo.closeMs) {
      activeWindow = {
        ticker: windowInfo.ticker,
        closeMs: windowInfo.closeMs,
        startMs: windowInfo.startMs,
        snapshots: [],
        signaled: false,
      };
    }

    const minutesIntoWindow = (now - activeWindow.startMs) / (1000 * 60);
    const snap = { t: now, p: yesPct };
    activeWindow.snapshots.push(snap);

    // Keep only last 60 snapshots per window
    if (activeWindow.snapshots.length > 60) {
      activeWindow.snapshots.shift();
    }

    // Only scalp in the first DIP_WINDOW_MIN minutes
    if (activeWindow.signaled) return null;
    if (minutesIntoWindow > DIP_WINDOW_MIN) return null;

    // Dip detected: YES% in [25, 30]
    if (yesPct >= DIP_MIN && yesPct <= DIP_MAX) {
      const signal = {
        id: Date.now() + Math.random(),
        ticker: windowInfo.ticker,
        type: 'BUY YES',
        entryPct: yesPct,
        entryTime: now,
        minutesIntoWindow: Math.round(minutesIntoWindow * 10) / 10,
        status: 'active',
        exitPct: null,
        exitTime: null,
        multiplier: null,
        pnlCents: null,
      };
      signals.unshift(signal);
      save();
      activeWindow.signaled = true;
      this._notify(signal);
      return signal;
    }

    return null;
  }

  /**
   * Update all active signals with current price and check exits.
   * Returns array of signals that changed.
   */
  updateSignals(currentYesPct) {
    if (currentYesPct == null) return [];

    const changed = [];
    const now = Date.now();

    for (const s of signals) {
      if (s.status !== 'active') continue;

      // Value multiple vs entry (2.0 = position worth 2× what it cost)
      s.multiplier = currentYesPct / s.entryPct;

      // P&L in cents per contract: if we bought YES at entryPct, now worth currentYesPct
      s.pnlCents = (currentYesPct - s.entryPct).toFixed(1);

      // Exit targets
      if (currentYesPct >= EXIT_MIN && currentYesPct <= EXIT_MAX) {
        s.status = 'hit-target';
        s.exitPct = currentYesPct;
        s.exitTime = now;
        changed.push(s);
      } else if (currentYesPct <= STOP_LOSS) {
        s.status = 'stopped';
        s.exitPct = currentYesPct;
        s.exitTime = now;
        changed.push(s);
      } else {
        // Still active — update multiplier/P&L
        changed.push(s);
      }
    }

    if (changed.length) save();
    return changed;
  }

  getSignals() {
    return signals;
  }

  clear() {
    signals = [];
    save();
  }

  _notify(signal) {
    alertCallbacks.forEach(cb => cb(signal));
  }

  onAlert(cb) {
    alertCallbacks.push(cb);
  }
}

export const scalpEngine = new Scalper();
export { DIP_MIN, DIP_MAX, DIP_WINDOW_MIN, EXIT_MIN, EXIT_MAX, STOP_LOSS, load as loadSignals, save as saveSignals };
