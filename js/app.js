import {
  fetchOpenMarkets,
  fetchOrderbook,
  fetchCandlesticks,
  placeOrderLive,
  setTradingKey,
  clearTradingKey,
  loadTradingKey,
  getTradingKeyInfo,
  keyIdFromFilename,
  verifyTradingKey,
  kalshiGet,
} from './kalshi.js?v=11';
import { scalpEngine } from './scalper.js?v=14';
import { onSpot, onBook, getHolds, onHoldDone } from './watcher.js?v=2';
import { onQuote, getLastPaperEntryAt, hasPaperPos } from './bot.js?v=8';
import { onLiveQuote, armLive, disarmLive as disarmLiveEngine, setLiveLimits, resetLiveLimits as resetLiveLimitsEngine, isLiveArmed, getLiveLimits } from './live.js?v=15';
import { initAuth, auth as authApi } from './auth.js?v=5';
import * as Tactics from './tactics.js?v=3';

/**
 * Kalshi Scalp Overlay — main application.
 *
 * Kalshi = main scalping signal (YES% line chart, dip alerts, orderbook)
 * Coinbase = live reference price (WebSocket, shown alongside on chart)
 *
 * Tabs:
 *   Chart    — YES% line chart + Coinbase price reference + scalp dip alerts
 *   Orderbook — live YES/NO bid/ask ladder from Kalshi
 *   Scalp    — signal log with multipliers, P&L tracking, and order placement
 */

(function () {
  'use strict';

  // ========== Config ==========
  const POLL_MS = 1000;      // Kalshi orderbook poll (live chart); skipped when the tab is hidden
  const MAX_POINTS = 1800;   // chart history: 30 min at one point/second

  // Series -> reference price product mapping (Coinbase/Kraken/Bitstamp)
  const SERIES_MAP = {
    KXBTC15M: { product: 'BTC-USD', label: 'BTC 15m' },
    KXETH15M: { product: 'ETH-USD', label: 'ETH 15m' },
    KXSOL15M: { product: 'SOL-USD', label: 'SOL 15m' },
  };

  // ========== DOM ==========
  const chartContainer = document.getElementById('chart-container');
  const tabBtns = document.querySelectorAll('.tab-btn');
  const tabPanels = document.querySelectorAll('.tab-panel');

  // Chart tab DOM
  const currentSymbolEl = document.getElementById('current-symbol');
  const symbolDropdown = document.getElementById('symbol-dropdown');
  const yesPctEl = document.getElementById('yes-pct');
  const noPctEl = document.getElementById('no-pct');
  const yesMultEl = document.getElementById('yes-mult');
  const noMultEl = document.getElementById('no-mult');
  const binancePriceEl = document.getElementById('binance-price');
  const scalpBanner = document.getElementById('scalp-banner');
  const scalpTitle = document.getElementById('scalp-title');
  const scalpDetail = document.getElementById('scalp-detail');
  const scalpDismiss = document.getElementById('scalp-dismiss');
  const windowTimerEl = document.getElementById('window-timer');
  const windowTargetEl = document.getElementById('window-target');
  const windowDipEl = document.getElementById('window-dip');
  const connectionStatus = document.getElementById('connection-status');
  const lastUpdateEl = document.getElementById('last-update');
  const predStatsEl = document.getElementById('pred-stats');
  const predWrongBtn = document.getElementById('pred-wrong');
  const predLogEl = document.getElementById('pred-log');
  const predSummaryEl = document.getElementById('pred-summary');
  const pairGapEl = document.getElementById('pair-gap');

  // Position calculator (above the chart) + sell alert
  const entryPctInput = document.getElementById('entry-pct');
  const posPnlEl = document.getElementById('pos-pnl');
  const posHintEl = document.getElementById('pos-hint');
  const posSideBtns = document.querySelectorAll('.pos-side-btn');
  const exitFlash = document.getElementById('exit-flash');
  const exitAlert = document.getElementById('exit-alert');
  const exitAlertTitle = document.getElementById('exit-alert-title');
  const exitAlertDetail = document.getElementById('exit-alert-detail');

  // Orderbook tab DOM
  const obYesBids = document.getElementById('ob-yes-bids');
  const obYesAsks = document.getElementById('ob-yes-asks');
  const obBestYesBid = document.getElementById('ob-best-yes-bid');
  const obBestYesAsk = document.getElementById('ob-best-yes-ask');
  const obMid = document.getElementById('ob-mid');
  const obSpread = document.getElementById('ob-spread');

  // Scalp tab DOM
  const scalpList = document.getElementById('scalp-list');
  const scalpEnabledInput = document.getElementById('scalp-enabled');

  // Overlay app card DOM (bottom of Scalp + Trade)
  const overlayEnabledInput = document.getElementById('overlay-enabled');
  const overlayTickerSelect = document.getElementById('overlay-ticker');
  const overlayTickerNote = document.getElementById('app-ticker-note');
  const appVersionEl = document.getElementById('app-version');
  const appLiveEl = document.getElementById('app-live');
  const appLiveText = document.getElementById('app-live-text');
  const installPublicBtn = document.getElementById('install-public');
  const installPrivateBtn = document.getElementById('install-private');
  const appUpdateBtn = document.getElementById('app-update');
  const appInstallStatus = document.getElementById('app-install-status');

  // Live bot panel DOM (scalp tab)
  const keyIdInput = document.getElementById('key-id');
  const keyFileInput = document.getElementById('key-file');
  const keyStatusEl = document.getElementById('key-status');
  const keyVerifyBtn = document.getElementById('key-verify');
  const keyForgetBtn = document.getElementById('key-forget');
  const tradeAmountInput = document.getElementById('trade-amount');
  const placeOrderBtn = document.getElementById('place-order-btn');
  const tradeStatus = document.getElementById('trade-status');

  // ========== State ==========
  let currentSeries = 'KXBTC15M';
  let currentTicker = null;
  let windowInfo = null;
  let marketIsLive = true;
  let orderbook = null;
  let binancePrice = null;
  let chart = null;
  let yesLine = null;
  let noLine = null;
  let binanceLine = null;
  let targetLine = null;
  let candleHighLine = null;   // gold - current candle high
  let candleLowLine = null;    // gold - current candle low
  let candleHighSeries = null; // red - continuous line along every candle high
  let candleLowSeries = null;  // red - continuous line along every candle low
  let yesPrices = [];
  let noPrices = [];
  let binancePrices = [];
  let targetPrices = [];
  let pollTimer = null;
  let isDark = true;
  let lastRolloverAt = 0;
  let predUp = null;   // smoothed probability of an upward move (0..1)
  let predSide = 0;    // +1 showing "spike", -1 showing "drop" (hysteresis)
  let predConfident = false; // true when the displayed call is above the 55% floor
  let predImbalance = 0;     // last top-5 order-book imbalance (feature for retraining)
  let lastMissUntil = 0;
  let pairState = 'none'; // none | watch | collide | split

  // 3 wrong predictions in the same 15m window => pause scalping for 5s, then retry.
  let predWrongThisWindow = 0;
  let predWrongWindowTicker = null;
  let scalpCooldownUntil = 0;

  // Position calculator + sell alert (fed by the "My entry" input)
  const POS_KEY = 'kalshi_position_v1';
  // Kalshi fee schedule (cents): ceil(0.07 * shares * P * (1-P)) with P in dollars.
  // Equivalent cent form: ceil(7 * shares * pPct/100 * (1-pPct/100)).
  const takerFeeCents = (pPct, shares = 1) => {
    const P = Math.max(0, Math.min(100, Number(pPct) || 0)) / 100;
    const n = Math.max(1, Math.floor(Number(shares) || 1));
    return Math.ceil(0.07 * n * P * (1 - P) * 100);
  };
  let posEntry = null;             // your fill price in %
  let posSide = 'yes';             // 'yes' | 'no'
  let posPeakExit = null;          // best executable exit since entry (profit give-back)
  let exitAlertVisibleUntil = 0;   // banner auto-hide deadline
  let exitAlertSuppressUntil = 0;  // silence deadline after a false alarm
  let exitAlertKey = '';           // dedupe key for the current alert type
  let exitAlertFired = null;       // { key, at, bid, sell } for false-alarm detection
  let exitFlashAt = 0;             // last green flicker
  let exitFlashTimer = null;

  // Overlay app card: alert gating, default crypto ticker, PWA install
  const OVERLAY_KEY = 'kalshi_overlay_v1';
  const TICKER_SERIES = { BTC: 'KXBTC15M', ETH: 'KXETH15M', SOL: 'KXSOL15M' };
  let overlayEnabled = true;
  let overlayTicker = 'BTC';
  let installPromptEvent = null;
  let liveResetTimer = null;
  try {
    const savedOverlay = JSON.parse(localStorage.getItem(OVERLAY_KEY) || 'null');
    if (savedOverlay && typeof savedOverlay.enabled === 'boolean') overlayEnabled = savedOverlay.enabled;
    if (savedOverlay && TICKER_SERIES[savedOverlay.ticker]) overlayTicker = savedOverlay.ticker;
  } catch (_) {}

  // Rule switch (global, one active at a time)
  const RULE_KEY = 'kalshi_active_rule_v1';
  let activeRule = 'scalp'; // 'scalp' | 'trade'
  try {
    const savedRule = localStorage.getItem(RULE_KEY);
    if (savedRule === 'trade' || savedRule === 'scalp') activeRule = savedRule;
  } catch (_) {}

  function getActiveRule() {
    try {
      const saved = localStorage.getItem(RULE_KEY);
      if (saved === 'trade' || saved === 'scalp') activeRule = saved;
    } catch (_) {}
    return activeRule === 'trade' ? 'trade' : 'scalp';
  }
  function setActiveRule(next) {
    activeRule = (next === 'trade') ? 'trade' : 'scalp';
    try { localStorage.setItem(RULE_KEY, activeRule); } catch (_) {}
    const sel = document.getElementById('rule-select');
    if (sel && sel.value !== activeRule) sel.value = activeRule;
    syncRuleUi();
  }
  function syncRuleUi() {
    const rule = getActiveRule();
    const sel = document.getElementById('rule-select');
    if (sel && sel.value !== rule) sel.value = rule;
    const st = document.getElementById('rule-status');
    if (st) {
      st.textContent = rule === 'trade'
        ? 'Rule: Trade rule (active) - settlement read from first 3 candles + resting orders'
        : 'Rule: Scalp rule (active) - dip/scalp signals';
    }
  }

  function firstWindowCandles() {
    if (!windowInfo || !isFinite(windowInfo.startMs)) return [];
    const startMin = Math.floor(windowInfo.startMs / 60000) * 60;
    return (yesCandles || [])
      .filter(c => c && isFinite(c.time) && c.time >= startMin && c.time < startMin + 15 * 60)
      .sort((a,b) => a.time - b.time)
      .slice(0, 3);
  }

  // First ~3 minutes of the LIVE window as a tickable "image" for the tactics
  // early-compare. Prefer the 1m tactics candles, then the 1m backup (5s mode
  // rebuilds yesCandles into 5s buckets), then the normal 1m candles.
  function firstWindowEarlyInfo() {
    if (!windowInfo || !isFinite(windowInfo.startMs)) return { closes: [], bucket: null };
    const startSec = Math.floor(windowInfo.startMs / 60000) * 60;
    const sources = [];
    if (Array.isArray(tacticsCandles) && tacticsCandles.length) sources.push(tacticsCandles);
    if (Array.isArray(yesCandles1mBackup) && yesCandles1mBackup.length) sources.push(yesCandles1mBackup);
    sources.push(yesCandles);
    for (const src of sources) {
      const closes = (src || [])
        .filter(c => c && isFinite(c.time) && isFinite(c.close) && c.time >= startSec && c.time < startSec + 3 * 60)
        .sort((a, b) => a.time - b.time)
        .map(c => Number(c.close))
        .slice(0, 3);
      if (closes.length >= 2) return { closes, bucket: Math.floor(startSec / 900) };
    }
    return { closes: [], bucket: Math.floor(startSec / 900) };
  }

  function restingBookLean(ob) {
    const bidVol = (ob?.yesBids || []).slice(0, 5).reduce((a, l) => a + (Number(l.size) || 0), 0);
    const askVol = (ob?.noBids  || []).slice(0, 5).reduce((a, l) => a + (Number(l.size) || 0), 0); // NO bids = resting YES asks
    const total = bidVol + askVol;
    const ratio = total > 0 ? bidVol / total : 0.5;
    return { bidVol, askVol, total, ratio, yesLean: ratio >= 0.52, noLean: ratio <= 0.48 };
  }

  function graphDirectionUp() {
    // "direction point of graph": recent in-window YES% movement.
    const startMs = windowInfo?.startMs || 0;
    const pts = (yesPrices || []).filter(p => (p.time * 1000) >= startMs).slice(-8);
    if (pts.length < 2) return { up: false, down: false, flat: true, delta: 0 };
    const first = pts[Math.max(0, pts.length - 4)].value;
    const last = pts[pts.length - 1].value;
    const delta = last - first;
    return { up: delta > 0.15, down: delta < -0.15, flat: Math.abs(delta) <= 0.15, delta, last, first };
  }

  function tradeRuleDecision(ob) {
    const candles = firstWindowCandles();
    const have = candles.length;
    const need = 3;
    let up = 0, down = 0, flat = 0;
    candles.forEach(c => {
      if (c.close > c.open) up++; else if (c.close < c.open) down++; else flat++;
    });
    const momentum = have >= 2 ? (candles[have-1].close - candles[0].open) : 0;
    const bids = (ob && ob.yesBids || []).slice(0,5).reduce((s,l)=>s + (Number(l.size)||0), 0);
    const asks = (ob && ob.noBids || []).slice(0,5).reduce((s,l)=>s + (Number(l.size)||0), 0); // NO bids = YES asks
    const total = bids + asks;
    const bidPct = total > 0 ? bids / total : 0.5;
    const bookScore = (bidPct - 0.5) * 2; // -1..1
    const candleScore = (up - down) + Math.max(-2, Math.min(2, momentum / 2));
    const vol = volumeSignal(ob);
    // Volume is a confidence factor (same for both rules): over min = +confirm, under min = -false-reading risk.
    const score = candleScore + bookScore + (vol.score * 0.75);
    const volTag = vol.over ? `VOL+ ${vol.vol}/${vol.min}` : `VOL- ${vol.vol}/${vol.min} (low vol risk)`;
    let side = 'WAIT';
    let reason = `waiting for first 3 candles (${have}/${need}) | ${volTag}`;
    if (have >= 3) {
      if (!vol.over) {
        side = 'NEUTRAL';
        reason = `low order volume (${vol.vol} < ${vol.min}) - false-reading risk, wait | up ${up}/3, book ${(bidPct*100).toFixed(0)}% YES`;
      } else if (score >= 1.5) {
        side = 'YES';
        reason = `first 3 candles + resting orders lean YES (up ${up}/3, book ${(bidPct*100).toFixed(0)}% YES, ${volTag})`;
      } else if (score <= -1.5) {
        side = 'NO';
        reason = `first 3 candles + resting orders lean NO (down ${down}/3, book ${(bidPct*100).toFixed(0)}% YES, ${volTag})`;
      } else {
        side = 'NEUTRAL';
        reason = `mixed signal after 3 candles (up ${up}/3, book ${(bidPct*100).toFixed(0)}% YES, ${volTag})`;
      }
    } else if (have > 0) {
      reason = `reading first 3 candles (${have}/3) - up ${up} down ${down} - book ${(bidPct*100).toFixed(0)}% YES | ${volTag}`;
    }
    return { side, reason, have, need, up, down, bidPct, score, momentum, vol };
  }

  // Chart history (survives refresh) + line/candlestick mode
  const HIST_KEY = 'kalshi_chart_hist_v1';
  const MODE_KEY = 'kalshi_chart_mode_v1';
  const CANDLE_5S_KEY = 'kalshi_candle_5s_v1';
  const CANDLE_MAX = 720;        // 12h of 1-minute candles
  let candlesSeries = null;
  let volumeSeries = null;
  let yesCandles = [];           // {time, open, high, low, close} in YES %
  let chartMode = (() => {
    try { return localStorage.getItem(MODE_KEY) === 'candles' ? 'candles' : 'line'; }
    catch (_) { return 'line'; }
  })();
  let candle5sEnabled = (() => {
    try { return localStorage.getItem(CANDLE_5S_KEY) === '1'; } catch (_) { return false; }
  })();
  let candle5sTimer = null;
  let yesCandles1mBackup = null; // preserves 1m candles when 5s progression is on

  function candleBucketSec() { return candle5sEnabled ? 5 : 60; }

  function rebuildCandlesForMode() {
    if (!windowInfo) return;
    const from = Math.floor(windowInfo.startMs / 1000);
    const to = Math.floor(windowInfo.closeMs / 1000);
    const sec = candleBucketSec();
    const by = new Map();
    // Build from per-second YES prices in the current window (works for 1m and 5s).
    for (const p of (yesPrices || [])) {
      if (!p || p.time < from || p.time > to) continue;
      const b = Math.floor(p.time / sec) * sec;
      const v = Number(p.value);
      if (!isFinite(v)) continue;
      const ex = by.get(b);
      if (!ex) by.set(b, { time: b, open: v, high: v, low: v, close: v, volume: 0 });
      else { ex.high = Math.max(ex.high, v); ex.low = Math.min(ex.low, v); ex.close = v; }
    }
    // Merge known volumes (from 1m backup / current candles) into same-or-containing buckets.
    const volSources = []
      .concat(Array.isArray(yesCandles1mBackup) ? yesCandles1mBackup : [])
      .concat(Array.isArray(yesCandles) ? yesCandles : []);
    for (const c of volSources) {
      const t = Number(c && c.time);
      const vol = Math.max(0, Number(c && c.volume) || 0);
      if (!isFinite(t) || vol <= 0) continue;
      const b = Math.floor(t / sec) * sec;
      const ex = by.get(b);
      if (ex) ex.volume = Math.max(Number(ex.volume) || 0, vol);
    }
    // Ensure latest live bucket gets current live volume estimate.
    const liveVol = totalOrderVolumeLive(orderbook);
    const nowSec = Math.floor(Date.now() / 1000);
    const curB = Math.floor(nowSec / sec) * sec;
    const cur = by.get(curB);
    if (cur && liveVol > 0) cur.volume = Math.max(Number(cur.volume) || 0, liveVol);
    yesCandles = [...by.values()].sort((a, b) => a.time - b.time).slice(-CANDLE_MAX);
    applySeriesData();
  }

  function setCandle5sEnabled(on) {
    const next = !!on;
    if (next === candle5sEnabled) { renderCandleVolumeUi(); return; }
    if (next) {
      // backup 1m candles before switching to 5s progression view
      yesCandles1mBackup = (yesCandles || []).map(c => ({ ...c }));
    }
    candle5sEnabled = next;
    try { localStorage.setItem(CANDLE_5S_KEY, candle5sEnabled ? '1' : '0'); } catch (_) {}
    if (!candle5sEnabled && Array.isArray(yesCandles1mBackup) && yesCandles1mBackup.length) {
      // restore 1m view, then rebuild from prices to include latest progress
      yesCandles = yesCandles1mBackup.map(c => ({ ...c }));
    }
    if (candle5sEnabled && chartMode !== 'candles') setChartMode('candles');
    rebuildCandlesForMode();
    renderCandleVolumeUi();
  }
  let histSaveAt = 0;

  // ========== Prediction journal + self-correction ==========
  // Every call is snapshot at most every 5s and scored against the reference
  // price 30s later. Misses feed a per-series bias (online calibration) and are
  // kept in localStorage so the odds keep improving and the history survives
  // reloads.
  // v2 key: older dashboard tabs (still on the previous bundle) keep rewriting
  // v1 with their stale in-memory copy, which used to erase new fields such as
  // daily roll-ups, the replay flag and the client id. Reading/writing v2 keeps
  // this bundle's journal isolated from those stale tabs.
  const PRED_KEY = 'kalshi_pred_journal_v2';
  const PRED_LEGACY_KEY = 'kalshi_pred_journal_v1';
  const PRED_CLIENT_KEY = 'kalshi_pred_client_v1';
  const PRED_HORIZON_MS = 30000;
  const PRED_LOG_MAX = 600;
  const PRED_MOVE_EPS = 0.00005; // ignore moves under 0.005%
  const PRED_MIN_PCT = 55;       // ignore 55% and below (no edge)
  const MODEL_VERSION = 3;       // v3: window-level review, finer buckets, holdout tags
  const SYNC_URL = '/api/pred/journal';
  const REMOTE_MODEL_URL = '/api/pred/model';

  let predModel = loadPredModel();

  function makeClientId() {
    const a = new Uint8Array(8);
    try { crypto.getRandomValues(a); } catch (_) {}
    return Array.from(a, x => x.toString(16).padStart(2, '0')).join('');
  }

  // Stable anonymous id so the daily review feed can keep this browser's log
  // without asking anyone to sign in. Stored in its own key: an older dashboard
  // tab can still rewrite the journal JSON with its stale in-memory copy, and we
  // don't want that to rotate this browser's identity.
  function readPredClientId() {
    const ok = v => typeof v === 'string' && /^[a-z0-9]{6,40}$/i.test(v);
    try {
      const own = localStorage.getItem(PRED_CLIENT_KEY);
      if (ok(own)) return own;
    } catch (_) {}
    if (ok(predModel.clientId)) return predModel.clientId; // migrate the old copy
    return makeClientId();
  }

  let predClientId = readPredClientId();
  predModel.clientId = predClientId;
  try { localStorage.setItem(PRED_CLIENT_KEY, predClientId); } catch (_) {}
  savePredModel();

  function loadPredModel() {
    const parse = key => {
      try {
        const m = JSON.parse(localStorage.getItem(key) || 'null');
        if (m && typeof m === 'object') return m;
      } catch (_) {}
      return null;
    };
    // Prefer v2; fall back to the legacy v1 key once and migrate it forward.
    const m = parse(PRED_KEY) || parse(PRED_LEGACY_KEY);
    if (m) {
      return {
        ...m,
        bias: (m.bias && typeof m.bias === 'object') ? m.bias : {},
        weights: (m.weights && typeof m.weights === 'object') ? m.weights : {},
        pending: Array.isArray(m.pending) ? m.pending : [],
        log: Array.isArray(m.log) ? m.log : [],
        daily: (m.daily && typeof m.daily === 'object') ? m.daily : {},
        windows: (m.windows && typeof m.windows === 'object') ? m.windows : {},
        modelApplied: (m.modelApplied && typeof m.modelApplied === 'object') ? m.modelApplied : {},
      };
    }
    return { bias: {}, weights: {}, pending: [], log: [], daily: {}, windows: {}, modelApplied: {} };
  }

  function savePredModel() {
    try { localStorage.setItem(PRED_KEY, JSON.stringify(predModel)); } catch (_) {}
  }

  // One-time replay of calls logged before the learnable-imbalance model existed.
  // Those rows carry the starting vote %, the direction and the result, so they
  // can still recalibrate the per-series intercept (w0). Misses weigh more.
  function replayHistory() {
    if (predModel.replayed) return;
    const rows = (predModel.log || []).filter(r => (r.hit === true || r.hit === false));
    // Group the one-time correction by series and cap it. Replaying hundreds of
    // old rows one step at a time used to over-correct the intercept.
    const deltas = {};
    const counts = {};
    for (const r of rows) {
      const series = r.series || currentSeries;
      const start = isFinite(Number(r.start)) ? Number(r.start) : 50;
      const pUp = isFinite(Number(r.pUp))
        ? Number(r.pUp)
        : (r.vote === true || r.dir === 'spike' ? Math.max(0.5, start / 100) : Math.min(0.5, 1 - start / 100));
      const voteUp = (r.vote === true) || r.dir === 'spike' || (r.vote !== false && pUp >= 0.5);
      // If the call was correct the move matched the vote; otherwise it inverted.
      const truth = r.hit ? (voteUp ? 1 : 0) : (voteUp ? 0 : 1);
      const lr = r.hit ? 0.03 : 0.10;
      deltas[series] = (deltas[series] || 0) + lr * (truth - pUp);
      counts[series] = (counts[series] || 0) + 1;
    }
    let trained = 0;
    for (const series of Object.keys(deltas)) {
      const w = modelWeights(series);
      const step = clampNum(deltas[series], -0.75, 0.75);
      w.w0 = clampNum(w.w0 + step, -1.8, 1.8);
      predModel.weights[series] = {
        w0: +w.w0.toFixed(4),
        w1: +w.w1.toFixed(4),
        w2: +(w.w2 || 0).toFixed(4),
        w3: +(w.w3 || 0).toFixed(4),
        n: w.n + counts[series],
      };
      predModel.bias[series] = +clampNum(w.w0, -1.2, 1.2).toFixed(4);
      trained += counts[series];
    }
    predModel.replayed = true;
    predModel.replayedAt = Date.now();
    predModel.replayedCount = trained;
    savePredModel();
  }

  // ========== Daily review sync (dashboard -> Claude Desktop -> model) ==========
  // The browser is the only place that has the full call history, so it posts a
  // compact snapshot to the private KV feed. Claude Desktop reads it through the
  // MCP tool get_prediction_review and writes calibration back with
  // submit_model_update; the dashboard applies that on the next load.
  let lastSyncAt = 0;
  let syncInFlight = false;
  let lastRemoteModelAt = 0;

  function renderSyncStatus() {
    const el = document.getElementById('pred-sync');
    if (!el) return;
    const reviewed = predModel.modelReviewedAt
      ? ' Reviewed model applied ' + new Date(predModel.modelReviewedAt).toLocaleString() +
        (predModel.modelNote ? ' — ' + predModel.modelNote : '') + '.'
      : '';
    if (predModel.lastSyncAt) {
      el.textContent = 'Review feed: ' + new Date(predModel.lastSyncAt).toLocaleTimeString() +
        (predModel.modelReviewedAt ? ' ✓' : '');
      el.className = 'pred-sync good';
      el.title = 'Calls sync to the private feed that Claude Desktop reads for the daily review.' + reviewed;
    } else {
      el.textContent = 'Review feed: waiting';
      el.className = 'pred-sync';
      el.title = reviewed.trim() || 'Waiting for the first sync to the private review feed.';
    }
  }

  function syncJournal(force, beacon) {
    const now = Date.now();
    if (!force && now - lastSyncAt < 60000) return;
    if (syncInFlight) return;
    lastSyncAt = now;
    try {
      const rows = (predModel.log || []).slice(0, 300).map(r => ({
        t: r.t,
        s: r.series,
        start: r.start,
        pUp: r.pUp,
        vote: r.vote,
        dir: r.dir,
        hit: r.hit,
        movePct: r.movePct,
        win: r.win || null,
        min: r.min != null ? r.min : null,
        modelV: r.modelV || 0,
        frozen: !!r.frozen,
        paper: null,
        feats: r.feats || (r.imbalance != null ? { imb: r.imbalance, yesMom: 0, refMom: 0 } : null),
      }));
      const payload = {
        clientId: predClientId,
        series: currentSeries,
        appVersion: MODEL_VERSION,
        weights: modelWeights(currentSeries),
        counts: predCounts(),
        daily: Object.fromEntries(Object.entries(predModel.daily || {}).map(([d, v]) => [d, { ...v, paper: 0 }])),
        windows: predModel.windows || {},
        log: rows,
        holds: getHolds(),
      };
      const body = JSON.stringify(payload);
      if (body.length > 200000) return;

      if (beacon && navigator.sendBeacon) {
        const blob = new Blob([body], { type: 'application/json' });
        navigator.sendBeacon(SYNC_URL, blob);
        predModel.lastSyncAt = now;
        savePredModel();
        return;
      }

      syncInFlight = true;
      fetch(SYNC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      })
        .then(r => {
          if (!r.ok) return;
          predModel.lastSyncAt = Date.now();
          savePredModel();
          renderSyncStatus();
        })
        .catch(() => {})
        .finally(() => { syncInFlight = false; });
    } catch (_) {
      syncInFlight = false;
    }
  }

  // Pull reviewed calibration (if Claude wrote any) and apply it once per version.
  async function loadRemoteModel() {
    if (Date.now() - lastRemoteModelAt < 30000) return;
    lastRemoteModelAt = Date.now();
    try {
      const series = currentSeries;
      const r = await fetch(`${REMOTE_MODEL_URL}?series=${encodeURIComponent(series)}`, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (!r.ok) return;
      const data = await r.json();
      const m = data && data.model;
      if (!m || !isFinite(Number(m.version))) return;
      predModel.modelApplied = predModel.modelApplied || {};
      if (Number(predModel.modelApplied[series] || 0) >= Number(m.version)) return;

      const cur = modelWeights(series);
      const pick = (v, fallback, lo, hi) => (isFinite(Number(v)) ? clampNum(Number(v), lo, hi) : fallback);
      predModel.weights[series] = {
        w0: pick(m.w0, cur.w0, -1.8, 1.8),
        w1: pick(m.w1, cur.w1, -3.5, 3.5),
        w2: pick(m.w2, cur.w2, -2.5, 2.5),
        w3: pick(m.w3, cur.w3, -2.5, 2.5),
        n: cur.n,
      };
      predModel.modelApplied[series] = Number(m.version);
      predModel.modelReviewedAt = m.updatedAt || new Date(Number(m.version)).toISOString();
      predModel.modelNote = m.note || '';
      predModel.frozenUntil = Number(m.frozenUntil) || 0;
      predModel.frozenWeights = m.frozenWeights || null;
      savePredModel();
      renderPredStats();
      renderSyncStatus();
      // Adopt the reviewed calibration immediately instead of easing into it.
      predUp = null;
      renderPrediction(orderbook);
    } catch (_) {}
  }

  // ========== Chart history persistence ==========
  function loadAllHist() {
    try { return JSON.parse(localStorage.getItem(HIST_KEY) || '{}') || {}; }
    catch (_) { return {}; }
  }

  function restoreHist() {
    const h = loadAllHist()[currentSeries];
    if (!h) return;
    const cutoff = Math.floor(Date.now() / 1000) - 12 * 3600;
    const keep = a => (Array.isArray(a) ? a : []).filter(p => p && isFinite(p.time) && p.time >= cutoff);
    yesPrices = keep(h.yesPrices);
    noPrices = keep(h.noPrices);
    binancePrices = keep(h.binancePrices);
    yesCandles = keep(h.candles);
  }

  function saveHist(force) {
    const now = Date.now();
    if (!force && now - histSaveAt < 3000) return;
    histSaveAt = now;
    try {
      const all = loadAllHist();
      const cutoff = Math.floor(now / 1000) - 12 * 3600;
      const trim = (a, cap) => (a || []).filter(p => p && p.time >= cutoff).slice(-cap);
      all[currentSeries] = {
        ticker: currentTicker,
        yesPrices: trim(yesPrices, MAX_POINTS),
        noPrices: trim(noPrices, MAX_POINTS),
        binancePrices: trim(binancePrices, MAX_POINTS),
        candles: trim(yesCandles, CANDLE_MAX),
        savedAt: now,
      };
      // Keep at most the three supported series.
      const keys = Object.keys(all);
      if (keys.length > 3) {
        keys.sort((a, b) => (all[a].savedAt || 0) - (all[b].savedAt || 0));
        for (const k of keys.slice(0, keys.length - 3)) delete all[k];
      }
      localStorage.setItem(HIST_KEY, JSON.stringify(all));
    } catch (_) {}
  }

  function clampNum(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  // Per-series online logistic ensemble. Three normalised signals share one
  // intercept and one weight each:
  //   imb    = top-5 order-book bid/ask imbalance (order flow)
  //   yesMom = YES% change over the last ~60s (contract momentum)
  //   refMom = reference-price return over the last ~60s (spot momentum)
  // Weights start at the old single-signal values, so nothing changes until the
  // new features earn their keep through online training.
  function modelWeights(series) {
    const w = predModel.weights && predModel.weights[series];
    if (w && isFinite(w.w0) && isFinite(w.w1)) {
      return {
        w0: Number(w.w0),
        w1: Number(w.w1),
        w2: isFinite(w.w2) ? Number(w.w2) : 0,
        w3: isFinite(w.w3) ? Number(w.w3) : 0,
        n: Number(w.n) || 0,
      };
    }
    // Migrate the old single-number bias into the ensemble's intercept.
    const legacy = Number(predModel.bias && predModel.bias[series]);
    return {
      w0: isFinite(legacy) ? clampNum(legacy, -1.2, 1.2) : 0,
      w1: 1.8,
      w2: 0,
      w3: 0,
      n: 0,
    };
  }

  // Value of a stored {time, value} series at (or just before) N seconds ago.
  function valueAt(arr, secondsAgo) {
    if (!arr || !arr.length) return null;
    const target = Math.floor(Date.now() / 1000) - secondsAgo;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].time <= target) return arr[i].value;
    }
    return arr[0].value;
  }

  function buildFeatures(imbalance) {
    const yesNow = orderbook ? orderbook.yesPct() : null;
    const yes60 = valueAt(yesPrices, 60);
    const refNow = binancePrice;
    const ref60 = valueAt(binancePrices, 60);
    return {
      imb: clampNum(imbalance || 0, -1, 1),
      // 10 YES points over a minute saturates the feature.
      yesMom: (yesNow != null && yes60 != null) ? clampNum((yesNow - yes60) / 10, -1, 1) : 0,
      // 5 bps over a minute saturates the feature.
      refMom: (refNow != null && ref60 != null && ref60 > 0)
        ? clampNum(((refNow - ref60) / ref60) / 0.0005, -1, 1)
        : 0,
    };
  }

  function featureVec(feats) {
    if (typeof feats === 'number') return [clampNum(feats, -1, 1), 0, 0];
    const f = feats || {};
    return [
      clampNum(f.imb || 0, -1, 1),
      clampNum(f.yesMom || 0, -1, 1),
      clampNum(f.refMom || 0, -1, 1),
    ];
  }

  function modelProb(series, feats) {
    const w = modelWeights(series);
    const [x1, x2, x3] = featureVec(feats);
    const z = w.w0 + w.w1 * x1 + w.w2 * x2 + w.w3 * x3;
    return 1 / (1 + Math.exp(-z));
  }

  // Online logistic update. Wrong calls take a much bigger step than right ones,
  // so the model is retrained mainly by its mistakes (all three signal weights).
  function trainWeights(series, feats, y, wrong) {
    // A reviewed model is frozen for its holdout window so out-of-sample calls
    // can be judged fairly. Scoring still happens; only learning pauses.
    if (predModel.frozenUntil && Date.now() < predModel.frozenUntil) return;
    const w = modelWeights(series);
    const [x1, x2, x3] = featureVec(feats);
    const p = 1 / (1 + Math.exp(-(w.w0 + w.w1 * x1 + w.w2 * x2 + w.w3 * x3)));
    const lr = wrong ? 0.22 : 0.05;
    const err = y - p;
    w.w0 = clampNum(w.w0 + lr * err, -1.8, 1.8);
    w.w1 = clampNum(w.w1 + lr * err * x1, -3.5, 3.5);
    w.w2 = clampNum(w.w2 + lr * err * x2, -2.5, 2.5);
    w.w3 = clampNum(w.w3 + lr * err * x3, -2.5, 2.5);
    w.n += 1;
    if (!predModel.weights) predModel.weights = {};
    predModel.weights[series] = {
      w0: +w.w0.toFixed(4),
      w1: +w.w1.toFixed(4),
      w2: +w.w2.toFixed(4),
      w3: +w.w3.toFixed(4),
      n: w.n,
    };
    predModel.bias[series] = +clampNum(w.w0, -1.2, 1.2).toFixed(4);
  }

  const PRED_CONF_BUCKETS = ['56-60', '61-65', '66-70', '71-75', '76-80', '81-85', '86-90', '91-100'];
  function confidenceBucket(pct) {
    if (pct <= 60) return '56-60';
    if (pct <= 65) return '61-65';
    if (pct <= 70) return '66-70';
    if (pct <= 75) return '71-75';
    if (pct <= 80) return '76-80';
    if (pct <= 85) return '81-85';
    if (pct <= 90) return '86-90';
    return '91-100';
  }

  // One row per 15m market window. Six-second calls are not independent, so the
  // review counts windows (not calls) and keeps the minute/direction pattern.
  function trackWindow(series, win, min, pct, hit, dir, modelV, ts) {
    if (!win) return;
    const key = String(win).slice(0, 60);
    const w = predModel.windows[key] || (predModel.windows[key] = {
      s: series, n: 0, hits: 0, miss: 0, votes: { spike: 0, drop: 0 }, mins: {}, buckets: {}, models: {},
      first: ts || Date.now(), last: ts || Date.now(),
    });
    w.s = series;
    w.n += 1;
    if (hit) w.hits += 1; else w.miss += 1;
    const d = dir === 'drop' ? 'drop' : 'spike';
    w.votes[d] = (w.votes[d] || 0) + 1;
    if (isFinite(min)) {
      const k = String(Math.max(0, Math.min(14, Math.floor(min))));
      const m = w.mins[k] || (w.mins[k] = { n: 0, hits: 0 });
      m.n += 1;
      if (hit) m.hits += 1;
    }
    const bk = confidenceBucket(pct);
    const wb = w.buckets[bk] || (w.buckets[bk] = { n: 0, hits: 0 });
    wb.n += 1;
    if (hit) wb.hits += 1;
    const mv = String(modelV || 0);
    const mm = w.models[mv] || (w.models[mv] = { n: 0, hits: 0 });
    mm.n += 1;
    if (hit) mm.hits += 1;
    w.last = Math.max(w.last || 0, ts || Date.now());
    const keys = Object.keys(predModel.windows).sort((a, b) =>
      (predModel.windows[a].last || 0) - (predModel.windows[b].last || 0));
    while (keys.length > 80) delete predModel.windows[keys.shift()];
  }

  // Rebuild window roll-ups from the visible log once, for calls made before
  // window tagging existed. Time-bucketed keys approximate the 15m market.
  function backfillWindows() {
    if (predModel.windowsBackfilled) return;
    for (const r of (predModel.log || []).slice().reverse()) {
      if (r.hit !== true && r.hit !== false) continue;
      const win = r.win || ('auto:' + Math.floor(r.t / 900000));
      trackWindow(r.series || currentSeries, win, r.min, r.start, r.hit, r.dir, r.modelV, r.t);
    }
    predModel.windowsBackfilled = true;
    savePredModel();
  }

  // Compact all-time daily roll-up so the daily review can cover more than the
  // last few hundred rows that fit in the visible log.
  function trackDaily(series, pct, hit, paper, dayOverride) {
    const day = dayOverride || new Date().toISOString().slice(0, 10);
    const daily = predModel.daily || (predModel.daily = {});
    const b = daily[day] || (daily[day] = { n: 0, hits: 0, miss: 0, paper: 0, buckets: {}, series: {} });
    b.n += 1;
    if (hit) b.hits += 1; else b.miss += 1;
    if (paper && isFinite(paper.pnl)) b.paper = +(b.paper + paper.pnl).toFixed(2);
    const bk = confidenceBucket(pct);
    const bucket = b.buckets[bk] || (b.buckets[bk] = { n: 0, hits: 0, miss: 0 });
    bucket.n += 1;
    if (hit) bucket.hits += 1; else bucket.miss += 1;
    const sr = b.series[series] || (b.series[series] = { n: 0, hits: 0, miss: 0 });
    sr.n += 1;
    if (hit) sr.hits += 1; else sr.miss += 1;
    const days = Object.keys(daily).sort();
    while (days.length > 14) delete daily[days.shift()];
  }

  // Seed the daily roll-up from calls that were logged before it existed.
  function backfillDaily() {
    if (predModel.dailyBackfilled) return;
    predModel.daily = predModel.daily || {};
    const already = new Set(Object.keys(predModel.daily));
    // Group by UTC day first, so a day is either skipped whole (already tracked)
    // or replayed whole. Replaying one row and skipping its siblings used to
    // under-count the day.
    const byDay = {};
    for (const r of (predModel.log || [])) {
      if (r.hit !== true && r.hit !== false) continue;
      if (!isFinite(r.t)) continue;
      const day = new Date(r.t).toISOString().slice(0, 10);
      if (already.has(day)) continue;
      (byDay[day] = byDay[day] || []).push(r);
    }
    const days = Object.keys(byDay).sort(); // oldest first, so the 14-day trim keeps the newest
    for (const day of days) {
      for (const r of byDay[day]) {
        const pct = isFinite(Number(r.start)) ? Number(r.start) : 50;
        trackDaily(r.series || currentSeries, pct, r.hit, null, day);
      }
    }
    predModel.dailyBackfilled = true;
    savePredModel();
  }


  function maybeTripScalpCooldown() {
    const winTicker = windowInfo && windowInfo.ticker ? windowInfo.ticker : null;
    if (predWrongWindowTicker !== winTicker) {
      predWrongWindowTicker = winTicker;
      predWrongThisWindow = 0;
    }
    predWrongThisWindow += 1;
    if (predWrongThisWindow >= 3 && Date.now() >= scalpCooldownUntil) {
      scalpCooldownUntil = Date.now() + 5000;
      const el = document.getElementById('bot-status');
      if (el) el.textContent = 'Paper bot: cooldown 5s (3 wrong predictions this window) — retrying…';
    }
  }
  function recordOutcome(series, snap, hit, movePct, manual) {
    const pUp = snap.pUp;
    const vote = pUp >= 0.5;              // boolean vote: true = spike, false = drop
    const dir = vote ? 'spike' : 'drop';
    const pct = Math.round((vote ? pUp : 1 - pUp) * 100);
    const entryYesPct = snap.yesPct != null
      ? snap.yesPct
      : (orderbook ? orderbook.yesPct() : null);

    // No dollar P&L here: this call is scored on a 30s price move, so it cannot be
    // paid out like a settled contract. Paper P&L lives in the Scalp signal log.
    const paper = null;

    const ruleAtCall = snap.rule || (getActiveRule() === 'trade' ? 'trade' : 'scalp');
    const tradeType = ruleAtCall === 'trade' ? 'settlement' : 'scalp';
    predModel.log.unshift({
      id: Date.now() + Math.random(),
      t: Date.now(),
      series,
      rule: ruleAtCall,
      tradeType,
      start: pct,          // starting vote scored when the call was made
      pUp: +pUp.toFixed(4),
      vote,                // boolean: true = spike, false = drop
      dir,
      hit,
      correct: hit,        // explicit boolean result (null until scored)
      imbalance: snap.imbalance != null ? +Number(snap.imbalance).toFixed(4) : null,
      feats: snap.feats || (snap.imbalance != null ? { imb: snap.imbalance, yesMom: 0, refMom: 0 } : null),
      entryYesPct: entryYesPct != null ? +entryYesPct.toFixed(1) : null,
      paper,
      movePct: movePct == null ? null : +movePct.toFixed(4),
      win: snap.win || (windowInfo && windowInfo.ticker) || null,
      min: snap.min != null ? snap.min : (windowInfo && windowInfo.startMs
        ? +Math.max(0, Math.min(14.99, (Date.now() - windowInfo.startMs) / 60000)).toFixed(2) : null),
      modelV: snap.modelV || 0,
      frozen: !!(predModel.frozenUntil && Date.now() < predModel.frozenUntil),
      manual: !!manual,});
    predModel.log = predModel.log.slice(0, PRED_LOG_MAX);
    if (hit === false) maybeTripScalpCooldown();
    if (hit != null) {
      trackDaily(series, pct, hit, paper);
      trackWindow(series, snap.win || (windowInfo && windowInfo.ticker) || ('auto:' + Math.floor(Date.now() / 900000)),
        snap.min, pct, hit, dir, snap.modelV || 0, Date.now());
    }
    if (hit === false) lastMissUntil = Date.now() + 5000;
  }

  // Score snapshots that are 30s old and retrain the bias toward the truth.
  function scorePredictions() {
    if (binancePrice == null) return;
    const now = Date.now();
    const due = predModel.pending.filter(s => now - s.t >= PRED_HORIZON_MS);
    if (!due.length) return;
    predModel.pending = predModel.pending.filter(s => now - s.t < PRED_HORIZON_MS);

    for (const s of due) {
      if (s.series !== currentSeries) continue;       // asset changed: drop old snapshots
      if (Date.now() - s.t > PRED_HORIZON_MS * 3) continue; // tab was hidden too long
      const move = (binancePrice - s.ref) / s.ref;
      if (Math.abs(move) < PRED_MOVE_EPS) continue; // flat: not a scorable call
      const up = move > 0;
      const predUpDir = s.pUp >= 0.5;
      const hit = up === predUpDir;
      const y = up ? 1 : 0;
      // Retrain the series model. Wrong calls move it hard; right calls barely.
      trainWeights(s.series, s.feats || s.imbalance, y, hit === false);
      recordOutcome(s.series, s, hit, move * 100, false);
    }
    savePredModel();
    renderPredStats();
    renderPredLog();
    syncJournal();
  }

  // Manual correction: "that call was wrong" — stronger gradient step.
  function logManualMiss() {
    if (predUp == null) return;
    const series = currentSeries;
    const last = predModel.pending.pop(); // newest snapshot if available
    const pUp = last ? last.pUp : predUp;
    // The caller flagged this call as wrong, so the true direction is the
    // opposite of the vote. Retrain the series model with a full-size step.
    const truth = pUp >= 0.5 ? 0 : 1;
    const feats = last && last.feats
      ? last.feats
      : { imb: last && last.imbalance != null ? last.imbalance : predImbalance, yesMom: 0, refMom: 0 };
    trainWeights(series, feats, truth, true);

    recordOutcome(series, {
      pUp,
      feats,
      imbalance: feats.imb,
      yesPct: last && last.yesPct != null ? last.yesPct : (orderbook ? orderbook.yesPct() : null),
    }, false, null, true);
    savePredModel();
    renderPredStats();
    renderPredLog();
    syncJournal(true);
    if (predStatsEl) {
      predStatsEl.dataset.flash = '1';
      setTimeout(() => { if (predStatsEl) delete predStatsEl.dataset.flash; }, 2500);
    }
  }

  function predCounts() {
    const scored = predModel.log.filter(r => r.correct != null || r.hit != null);
    const hits = scored.filter(r => r.hit === true).length;
    const miss = scored.filter(r => r.hit === false).length;
    const rate = scored.length ? Math.round((hits / scored.length) * 100) : null;
    let paper = 0;
    let paperBets = 0;
    for (const r of scored) {
      // stored r.paper values were inflated; ignore them
    }
    return { total: scored.length, hits, miss, rate, paper, paperBets };
  }

  function renderPredStats() {
    if (!predStatsEl) return;
    const c = predCounts();
    if (!c.total) {
      predStatsEl.textContent = 'Pred: —';
      predStatsEl.className = 'win-pred-score';
      return;
    }
    predStatsEl.textContent = `Pred: ${c.rate}% · ${c.hits}/${c.total}`;
    predStatsEl.className = 'win-pred-score ' + (c.rate >= 60 ? 'good' : c.rate < 45 ? 'bad' : 'mid');
    const w = modelWeights(currentSeries);
    predStatsEl.title = `${c.hits} correct · ${c.miss} wrong over ${c.total} scored calls. Per-series 3-signal model: order flow ${w.w1.toFixed(2)}, YES momentum ${w.w2.toFixed(2)}, spot momentum ${w.w3.toFixed(2)} (${w.n} online updates). Wrong calls retrain it harder; the nightly Claude review can also write weights back. Click ↺ wrong to force-correct one manually.`;
  }

  function renderPredSummary() {
    if (!predSummaryEl) return;
    const c = predCounts();
    if (!c.total) {
      predSummaryEl.innerHTML = '<span class="pred-chip">No scored calls yet</span>';
      return;
    }
    predSummaryEl.innerHTML = `
      <span class="pred-chip">${c.total} calls</span>
      <span class="pred-chip good">✓ ${c.hits} correct</span>
      <span class="pred-chip bad">✗ ${c.miss} wrong</span>
      <span class="pred-chip ${c.rate >= 60 ? 'good' : c.rate < 45 ? 'bad' : 'mid'}">${c.rate}% hit rate</span>
      <span class="pred-chip" title="One online ensemble per series, with three signals: order-book imbalance, YES% momentum and spot momentum.">3-signal model</span>
    `;
  }

  function renderPredLog() {
    if (!predLogEl) return;
    renderPredSummary();
    const rows = predModel.log.slice(0, 12);
    if (!rows.length) {
      predLogEl.innerHTML = '<div class="pred-empty">No calls scored yet — each prediction is checked 30s later.</div>';
      return;
    }
    predLogEl.innerHTML = rows.map(r => {
      const time = new Date(r.t).toLocaleTimeString();
      const result = r.hit === true ? '✓ correct' : r.hit === false ? '✗ wrong ↻' : '—';
      const move = r.movePct != null
        ? (r.movePct > 0 ? '+' : '') + r.movePct.toFixed(3) + '%'
        : (r.manual ? 'manual' : '—');
      const start = r.start != null ? r.start : r.pct;
      const vote = typeof r.vote === 'boolean' ? r.vote : (r.dir ? r.dir === 'spike' : null);
      const voteLabel = vote == null ? '—' : vote ? 'TRUE' : 'FALSE';
      const voteCls = vote == null ? 'none' : vote ? 'true' : 'false';
      const rule = r.rule || (r.tradeType === 'settlement' ? 'trade' : (r.tradeType === 'scalp' ? 'scalp' : null));
      const tradeType = r.tradeType || (rule === 'trade' ? 'settlement' : 'scalp');
      const tradeLabel = tradeType === 'settlement' ? 'settlement trade' : 'scalp trade';
      const tradeCls = tradeType === 'settlement' ? 'mid' : 'good';
      const rowCls = r.hit === true ? 'hit' : r.hit === false ? 'miss' : r.manual ? 'manual' : '';
      return `
        <div class="pred-row ${rowCls}"${r.hit === false ? ' title="Wrong call — this retrained the series model"' : ''}>
          <span class="pred-time">${time}</span>
          <span class="pred-call" title="Starting vote when the call was made">💡 ${start}% ${r.dir || ''}</span>
          <span class="pred-vote ${tradeCls}" title="Trade type follows the rule selected when this call was made">${tradeLabel}</span>
          <span class="pred-vote ${voteCls}" title="Boolean vote: TRUE = predicted spike, FALSE = predicted drop">${voteLabel}</span>
          <span class="pred-move">${move}</span>
          <span class="pred-res">${result}</span>
        </div>
      `;
    }).join('');
  }

  // Trading state
  let liveTrading = false;

  // ========== Chart setup ==========
  function createChart() {
    if (chart) chart.remove();
    volumeSeries = null;

    chart = LightweightCharts.createChart(chartContainer, {
      layout: {
        background: { type: 'solid', color: isDark ? '#0b0e11' : '#ffffff' },
        textColor: isDark ? '#848e9c' : '#333333',
      },
      grid: {
        vertLines: { color: isDark ? '#1e2329' : '#e0e3eb' },
        horzLines: { color: isDark ? '#1e2329' : '#e0e3eb' },
      },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      rightPriceScale: {
        borderColor: isDark ? '#1e2329' : '#e0e3eb',
        scaleMargins: { top: 0.15, bottom: 0.15 },
      },
      leftPriceScale: {
        borderColor: isDark ? '#1e2329' : '#e0e3eb',
        scaleMargins: { top: 0.15, bottom: 0.15 },
        visible: true,
      },
      timeScale: {
        borderColor: isDark ? '#1e2329' : '#e0e3eb',
        timeVisible: true,
        secondsVisible: false,
      },
      handleScroll: true,
      handleScale: true,
    });

    // YES % line (right scale, 0-100)
    yesLine = chart.addLineSeries({
      color: '#00bfff',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      priceScaleId: 'right',
      visible: chartMode === 'line',
    });

    // NO % line (right scale, 0-100)
    noLine = chart.addLineSeries({
      color: '#f6465d',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      priceScaleId: 'right',
      visible: chartMode === 'line',
    });

    // YES % candlesticks (right scale, 0-100) — one bar per minute. Palette
    // YES % candlesticks (right scale, 0-100) one bar per minute.
    // Blue when YES is leading/up, red when down.
    candlesSeries = chart.addCandlestickSeries({
      upColor: '#2f7bff',
      downColor: '#f6465d',
      borderUpColor: '#2f7bff',
      borderDownColor: '#f6465d',
      borderVisible: true,
      wickUpColor: '#2f7bff',
      wickDownColor: '#f6465d',
      // Red dashed last-price line + % label live inside the plot pane.
      priceLineVisible: true,
      priceLineColor: '#f6465d',
      priceLineWidth: 1,
      priceLineStyle: LightweightCharts.LineStyle.Dashed,
      lastValueVisible: true,
      priceScaleId: 'right',
      visible: chartMode === 'candles',
    });

    // Total order/contract volume per candle (histogram at bottom of price pane).
    volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: 'vol',
      lastValueVisible: false,
      priceLineVisible: false,
      visible: chartMode === 'candles',
    });
    chart.priceScale('vol').applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
      borderVisible: false,
    });

    // Glimmer-style linings: gold H/L markers on the live candle…
    candleHighLine = candlesSeries.createPriceLine({
      price: 0,
      color: 'rgba(240, 185, 11, 0.85)',
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Solid,
      axisLabelVisible: true,
      title: 'H',
    });
    candleLowLine = candlesSeries.createPriceLine({
      price: 0,
      color: 'rgba(240, 185, 11, 0.85)',
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Solid,
      axisLabelVisible: true,
      title: 'L',
    });

    // …and continuous red lines that trace every candle's high and low.
    candleHighSeries = chart.addLineSeries({
      color: '#ff3b30',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceScaleId: 'right',
      visible: chartMode === 'candles',
    });
    candleLowSeries = chart.addLineSeries({
      color: '#ff3b30',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      priceScaleId: 'right',
      visible: chartMode === 'candles',
    });
    if (yesCandles.length) candlesSeries.setData(yesCandles);
    updateCandleLinings();

    // Reference price line (left scale, asset price). It stays attached in both
    // modes to keep the left scale alive, but candle mode makes it transparent
    // so only the dashed target line is visible over the bars.
    binanceLine = chart.addLineSeries({
      color: chartMode === 'candles' ? 'rgba(0,0,0,0)' : '#0ecb81',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: chartMode === 'line',
      crosshairMarkerVisible: chartMode === 'line',
      priceScaleId: 'left',
      visible: true,
    });

    // Kalshi settlement target (left scale, asset price) — dashed yellow,
    // shown in both candle and line modes.
    targetLine = chart.addLineSeries({
      color: '#f0b90b',
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: true,
      priceScaleId: 'left',
      title: 'Target',
      visible: true,
    });

    // Dip zone bands on YES% scale (right)
    const dipBandTop = chart.addLineSeries({
      color: 'rgba(246, 70, 93, 0.35)',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      priceScaleId: 'right',
      visible: chartMode === 'line',
    });
    const dipBandBot = chart.addLineSeries({
      color: 'rgba(246, 70, 93, 0.35)',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      priceScaleId: 'right',
      visible: chartMode === 'line',
    });

    chart.__dipTop = dipBandTop;
    chart.__dipBot = dipBandBot;

    chart.priceScale('right').applyOptions({
      scaleMargins: { top: 0.2, bottom: 0.2 },
    });

    const ro = new ResizeObserver(entries => {
      if (entries.length === 0 || !entries[0].contentRect) return;
      chart.applyOptions({ width: entries[0].contentRect.width, height: entries[0].contentRect.height });
      renderPrediction(orderbook);
      renderPairAlert(orderbook);
    });
    ro.observe(chartContainer);

    chart.subscribeCrosshairMove((param) => {
      try {
        if (chartMode !== 'candles') return;
        if (!param || !param.time) { renderCandleVolumeUi(); return; }
        const t = Number(param.time);
        const c = (yesCandles || []).find(x => Number(x.time) === t);
        if (c) renderCandleVolumeUi(c.volume, c.time); else renderCandleVolumeUi();
      } catch (_) {}
    });

    chart.applyOptions({
      width: chartContainer.clientWidth,
      height: chartContainer.clientHeight,
    });

    // Prediction badge anchored to the reference-price line
    if (!document.getElementById('pred-bulb')) {
      const predBulb = document.createElement('div');
      predBulb.id = 'pred-bulb';
      predBulb.className = 'pred-bulb hidden';
      chartContainer.appendChild(predBulb);
    }

    // In-chart YES/NO convergence / divergence alert
    if (!document.getElementById('pair-alert')) {
      const pair = document.createElement('div');
      pair.id = 'pair-alert';
      pair.className = 'pair-alert hidden';
      chartContainer.appendChild(pair);
    }
  }

  // Lightweight Charts reports time/price coordinates relative to the plot
  // pane, not the container. Overlay badges therefore add the left price-scale
  // width, and get clamped to the pane so the "%" marker stays inside the graph
  // instead of covering the price axis or spilling outside the chart.
  function plotMetrics() {
    let leftW = 0, paneW = 0, paneH = 40;
    try {
      const ps = chart.priceScale('left');
      const w = ps && ps.width();
      if (Number.isFinite(w)) leftW = w;
    } catch (_) { leftW = 0; }
    try {
      const ts = chart.timeScale();
      const w = ts.width();
      const h = ts.height();
      paneW = Number.isFinite(w) ? w : Math.max(0, chartContainer.clientWidth - leftW);
      paneH = Math.max(40, chartContainer.clientHeight - (Number.isFinite(h) ? h : 0));
    } catch (_) {
      paneW = Math.max(0, chartContainer.clientWidth - leftW);
      paneH = Math.max(40, chartContainer.clientHeight);
    }
    return { leftW, paneW, paneH };
  }

  function placeOverlay(el, xPane, yPane) {
    if (!chart || !el) return;
    const { leftW, paneW, paneH } = plotMetrics();
    const w = el.offsetWidth || 60;
    const h = el.offsetHeight || 20;
    let left = leftW + (xPane == null ? paneW - 8 : xPane);
    // transform is translate(-100%, -50%): keep the whole badge inside the pane.
    left = Math.max(leftW + w + 3, Math.min(leftW + paneW - 3, left));
    const top = Math.max(h / 2 + 2, Math.min(paneH - h / 2 - 2, yPane == null ? paneH / 2 : yPane));
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  // Push all current series + window lines into the chart. Called after a theme
  // rebuild, a mode toggle, or a history restore.
  function applyWindowLines() {
    if (!chart || !windowInfo) return;
    const startSec = Math.floor(windowInfo.startMs / 1000);
    const closeSec = Math.floor(windowInfo.closeMs / 1000);
    if (chart.__dipTop) chart.__dipTop.setData([{ time: startSec, value: 30 }, { time: closeSec, value: 30 }]);
    if (chart.__dipBot) chart.__dipBot.setData([{ time: startSec, value: 25 }, { time: closeSec, value: 25 }]);
  }

  // Mirror the glimmer candle linings: gold H/L at the live bar and red lines
  // connected across every candle high / low.
  function updateCandleLinings() {
    if (!candlesSeries || !yesCandles.length) return;
    const last = yesCandles[yesCandles.length - 1];
    if (candleHighLine) candleHighLine.applyOptions({ price: last.high });
    if (candleLowLine) candleLowLine.applyOptions({ price: last.low });
    if (candleHighSeries) {
      candleHighSeries.setData(yesCandles.map(c => ({ time: c.time, value: c.high })));
    }
    if (candleLowSeries) {
      candleLowSeries.setData(yesCandles.map(c => ({ time: c.time, value: c.low })));
    }
  }

  function volumeData() {
    const min = volumeMinThreshold();
    return (yesCandles || []).map(c => {
      const up = Number(c.close) >= Number(c.open);
      const v = Math.max(0, Number(c.volume) || 0);
      const over = v >= min;
      // Volume factor: over min = green (+), under min = dark red (-).
      const color = over
        ? (up ? 'rgba(0,200,83,0.70)' : 'rgba(0,150,70,0.60)')
        : 'rgba(139,0,0,0.75)';
      return { time: c.time, value: v, color };
    });
  }

  async function fetchLastClosedWindow() {
    try {
      // Kalshi uses status=settled for finished 15m markets; status=closed
      // returns nothing. Bound the window so the read-only fallback is recent.
      const nowSec = Math.floor(Date.now() / 1000);
      const data = await kalshiGet(`/markets?status=settled&series_ticker=${encodeURIComponent(currentSeries)}&min_close_ts=${nowSec - 2 * 3600}&max_close_ts=${nowSec}&limit=20`);
      const now = Date.now();
      return (data.markets || [])
        .map((m) => {
          const closeMs = Date.parse(m.close_time);
          if (!isFinite(closeMs) || closeMs > now) return null;
          let target = null;
          for (const v of [m.floor_strike, m.cap_strike, m.strike_price]) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 100) { target = n; break; }
          }
          return {
            ticker: m.ticker,
            title: m.title || m.ticker,
            closeMs,
            startMs: closeMs - 15 * 60 * 1000,
            target,
            status: m.status,
          };
        })
        .filter(Boolean)
        .sort((a, b) => b.closeMs - a.closeMs)[0] || null;
    } catch (_) {
      return null;
    }
  }

  function setWindowTarget(w) {
    if (w && w.target != null) {
      const startSec = Math.floor(w.startMs / 1000);
      const closeSec = Math.floor(w.closeMs / 1000);
      targetPrices = [
        { time: startSec, value: w.target },
        { time: closeSec, value: w.target },
      ];
      if (targetLine) targetLine.setData(targetPrices);
    } else {
      targetPrices = [];
      if (targetLine) targetLine.setData([]);
    }
  }

  async function nextMarketOpenLabel() {
    try {
      const url = '/api/kalshi/markets?status=unopened&series_ticker=' +
        encodeURIComponent(currentSeries) + '&limit=100';
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      const opens = (data.markets || [])
        .map((m) => Date.parse(m.open_time))
        .filter((t) => isFinite(t) && t > Date.now())
        .sort((a, b) => a - b);
      if (!opens.length) return null;
      return new Date(opens[0]).toLocaleString([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
    } catch (_) {
      return null;
    }
  }

  function setChartEmpty(text) {
    if (!chartContainer) return;
    let el = document.getElementById('chart-empty');
    if (!text) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'chart-empty';
      el.className = 'chart-empty';
      chartContainer.appendChild(el);
    }
    el.textContent = text;
  }

  function renderCandleVolumeUi(hoverVol, hoverTime) {
    const bar = document.getElementById('candle-vol-bar');
    const totalEl = document.getElementById('candle-vol-total');
    const modeEl = document.getElementById('candle-vol-mode');
    if (bar) bar.style.display = (chartMode === 'candles') ? 'flex' : 'none';
    const last = (yesCandles || [])[yesCandles.length - 1];
    const v = hoverVol != null ? Math.max(0, Number(hoverVol) || 0) : (last ? Math.max(0, Number(last.volume) || 0) : 0);
    const t = hoverTime != null ? hoverTime : (last ? last.time : null);
    if (totalEl) {
      const label = hoverVol != null ? 'Candle vol' : 'Latest candle vol';
      const when = t ? new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
      totalEl.textContent = `${label}: ${v.toLocaleString()}${when ? ' · ' + when : ''}`;
      totalEl.title = 'Total order/contract volume for the selected candle (includes 5s progression when enabled).';
    }
    if (modeEl) modeEl.textContent = `5s progression: ${candle5sEnabled ? 'on' : 'off'}`;
    const btn = document.getElementById('candle-5s-btn');
    if (btn) {
      btn.textContent = `5s: ${candle5sEnabled ? 'On' : 'Off'}`;
      btn.classList.toggle('active', candle5sEnabled);
      btn.setAttribute('aria-pressed', candle5sEnabled ? 'true' : 'false');
    }
  }
  function totalOrderVolume() {
    const last = (yesCandles || [])[yesCandles.length - 1];
    return last ? Math.max(0, Number(last.volume) || 0) : 0;
  }

  function volumeMinThreshold() {
    const vals = (yesCandles || []).map(c => Math.max(0, Number(c.volume) || 0)).filter(v => v > 0);
    if (vals.length < 3) return 20;
    const sorted = vals.slice().sort((a,b)=>a-b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
    return Math.max(10, Math.round(median * 0.5));
  }

  // Live total order volume from top-of-book depth (fallback when candle volume missing).
  function totalOrderVolumeLive(ob) {
    if (!ob) return 0;
    const sum = (levels) => (levels || []).slice(0, 20).reduce((s, l) => s + (Number(l.size) || 0), 0);
    return Math.round(sum(ob.yesBids) + sum(ob.noBids));
  }

  function volumeSignal(ob) {
    let vol = totalOrderVolume();
    // Fallback to live top-of-book depth when candle volume is unavailable.
    if ((!vol || vol <= 0) && ob) vol = totalOrderVolumeLive(ob);
    const min = volumeMinThreshold();
    // If we still have no volume data, don't block decisions.
    if (!vol || vol <= 0) return { vol: 0, min, over: true, score: 0, label: 'VOL?', unknown: true };
    // over min => + (green/confident). under min => - (dark red / false-reading risk)
    const over = vol >= min;
    return { vol, min, over, score: over ? 1 : -1, label: over ? 'VOL+' : 'VOL-' };
  }

  function applySeriesData() {
    if (!chart) return;
    if (yesLine) yesLine.setData(yesPrices);
    if (noLine) noLine.setData(noPrices);
    if (binanceLine) binanceLine.setData(binancePrices);
    if (targetLine) targetLine.setData(targetPrices);
    if (candlesSeries) candlesSeries.setData(yesCandles);
    if (volumeSeries) volumeSeries.setData(volumeData());
    updateCandleLinings();
    applyWindowLines();
    if (chartMode === 'candles' && (!currentZoom || currentZoom === 'fit')) applySessionRange(true);
    renderCandleVolumeUi();
  }

  // Candles are a session view: keep only the current 15m window so the
  // candlestick chart opens on the live session instead of hours of old bars.
  // Line mode keeps the full 12h history in yesPrices/noPrices.
  function pruneCandles() {
    if (!windowInfo || !isFinite(windowInfo.startMs)) return;
    const from = Math.floor(windowInfo.startMs / 1000);
    const kept = yesCandles.filter(c => c.time >= from);
    if (kept.length !== yesCandles.length) yesCandles = kept;
  }

  function applySessionRange(force) {
    if (!chart || !windowInfo) return;
    if (!force && currentZoom && currentZoom !== 'fit') {
      renderPrediction(orderbook);
      renderPairAlert(orderbook);
      return;
    }
    const ts = chart.timeScale();
    const from = Math.floor(windowInfo.startMs / 1000);
    const to = Math.floor(windowInfo.closeMs / 1000);
    try {
      ts.setVisibleRange({ from, to });
    } catch (_) {
      ts.fitContent();
    }
    renderPrediction(orderbook);
    renderPairAlert(orderbook);
  }
  function updateModeButton() {
    const btn = document.getElementById('mode-btn');
    if (!btn) return;
    btn.classList.toggle('active', chartMode === 'candles');
    btn.textContent = chartMode === 'candles' ? 'Candles' : 'Line';
    btn.title = chartMode === 'candles'
      ? 'Candlestick chart (1m YES %). Click for line chart.'
      : 'Line chart. Click for candlesticks.';
  }

  function setChartMode(mode) {
    chartMode = mode === 'candles' ? 'candles' : 'line';
    try { localStorage.setItem(MODE_KEY, chartMode); } catch (_) {}
    const lineOn = chartMode === 'line';
    const candleOn = chartMode === 'candles';
    if (yesLine) yesLine.applyOptions({ visible: lineOn });
    if (noLine) noLine.applyOptions({ visible: lineOn });
    // The spot line feeds the left scale in both modes; only line mode paints it.
    if (binanceLine) binanceLine.applyOptions({
      color: lineOn ? '#0ecb81' : 'rgba(0,0,0,0)',
      lastValueVisible: lineOn,
      crosshairMarkerVisible: lineOn,
    });
    if (targetLine) targetLine.applyOptions({ visible: true });
    if (chart && chart.__dipTop) chart.__dipTop.applyOptions({ visible: lineOn });
    if (chart && chart.__dipBot) chart.__dipBot.applyOptions({ visible: lineOn });
    if (chart) chart.priceScale('left').applyOptions({ visible: true });
    if (candlesSeries) candlesSeries.applyOptions({ visible: candleOn });
    if (volumeSeries) volumeSeries.applyOptions({ visible: candleOn });
    if (candleHighSeries) candleHighSeries.applyOptions({ visible: candleOn });
    if (candleLowSeries) candleLowSeries.applyOptions({ visible: candleOn });
    updateModeButton();
    applySeriesData();
    if (chartMode === 'candles') {
      applySessionRange();
    } else {
      applyZoom(currentZoom);
    }
    renderCandleVolumeUi();
  }

  // ========== False-reading alert (visible) ==========
  let falseReadingUntil = 0;
  let falseReadingLastKey = '';
  function showFalseReading(reason, key) {
    const now = Date.now();
    const k = String(key || reason || '');
    if (k && k === falseReadingLastKey && now < falseReadingUntil - 500) return;
    falseReadingLastKey = k;
    falseReadingUntil = now + 12000;
    let el = document.getElementById('false-reading-alert');
    if (!el && chartContainer) {
      el = document.createElement('div');
      el.id = 'false-reading-alert';
      el.className = 'pred-alert';
      chartContainer.appendChild(el);
    }
    if (!el) return;
    el.textContent = 'FALSE READING: ' + String(reason || 'signal unreliable');
    el.classList.remove('hidden');
    el.style.display = 'block';
    setTimeout(() => {
      if (Date.now() >= falseReadingUntil && el) { el.classList.add('hidden'); el.style.display = 'none'; }
    }, 12100);
  }
  function clearFalseReading() {
    const el = document.getElementById('false-reading-alert');
    if (el) { el.classList.add('hidden'); el.style.display = 'none'; }
  }
  // ========== YES/NO pair alert (converge / diverge) ==========
  // The two lines mirror around 50. A shrinking gap means the market is
  // deciding toward a coin flip; a widening gap (one line 50% larger than the
  // other = YES 60 / NO 40) means conviction is building.
  function renderPairAlert(ob) {
    let el = document.getElementById('pair-alert');
    if (!el && chart) {
      el = document.createElement('div');
      el.id = 'pair-alert';
      el.className = 'pair-alert hidden';
      chartContainer.appendChild(el);
    }
    if (!el || !chart || !ob) return;

    const yp = ob.yesPct();
    const np = ob.noPct();
    if (yp == null || np == null) {
      el.classList.add('hidden');
      if (pairGapEl) { pairGapEl.textContent = 'Gap: —'; pairGapEl.className = 'win-gap'; }
      return;
    }

    const hi = Math.max(yp, np);
    const lo = Math.min(yp, np);
    const gap = hi - lo;
    const ratio = lo > 0 ? hi / lo : Infinity;

    // Thresholds with hysteresis: collide at 46/54 (gap 8), split at 60/40 (1.5x)
    if (gap <= 8) pairState = 'collide';
    else if (pairState === 'collide' && gap < 12) pairState = 'collide';
    else if (ratio >= 1.5) pairState = 'split';
    else if (pairState === 'split' && ratio > 1.42) pairState = 'split';
    else if (ratio >= 1.3) pairState = 'watch';
    else pairState = 'none';

    if (pairGapEl) {
      pairGapEl.textContent = `Gap: ${gap.toFixed(1)} pts · ${isFinite(ratio) ? ratio.toFixed(2) : '∞'}×`;
      pairGapEl.className = 'win-gap ' + (pairState === 'collide' ? 'near' : pairState === 'split' ? 'wide' : '');
      pairGapEl.title = 'YES/NO distance. "Near cross" = gap ≤ 8 pts; "wide" = one side is ≥ 1.5× the other (60/40).';
    }

    if (pairState === 'none') { el.classList.add('hidden'); return; }

    el.textContent = pairState === 'collide'
      ? `⚡ ${Math.round(hi)}/${Math.round(lo)} · near cross`
      : `${pairState === 'split' ? '↔' : '→'} ${Math.round(hi)}/${Math.round(lo)} · ${ratio.toFixed(2)}×`;
    el.className = 'pair-alert ' + pairState;

    let y = null;
    let xTime = null;
    if (chartMode === 'candles' && candlesSeries && yesCandles.length) {
      const lastC = yesCandles[yesCandles.length - 1];
      y = candlesSeries.priceToCoordinate(lastC.close);
      xTime = lastC.time;
    } else if (yesLine && noLine) {
      const ly = yesLine.priceToCoordinate(yp);
      const ny = noLine.priceToCoordinate(np);
      if (ly != null && ny != null) y = (ly + ny) / 2;
      const last = yesPrices[yesPrices.length - 1];
      xTime = last ? last.time : null;
    }
    if (y == null) { el.classList.add('hidden'); return; }

    let x = xTime != null ? chart.timeScale().timeToCoordinate(xTime) : null;
    if (x == null) x = chartContainer.clientWidth - 80;

    el.classList.remove('hidden');
    placeOverlay(el, x - 8, y);
  }

  // ========== Order-book prediction (spike / drop odds) ==========
  // Heuristic read of order flow: YES bids = buying pressure, NO bids are the
  // liquidity available to buy YES (i.e. YES asks) = selling pressure. The
  // top-5 imbalance maps to a 5-95% directional probability.
  function renderPrediction(ob) {
    const el = document.getElementById('pred-bulb');
    if (!el || !chart || !ob || binancePrice == null) return;

    const bidVol = (ob.yesBids || []).slice(0, 5).reduce((a, l) => a + (l.size || 0), 0);
    const askVol = (ob.noBids || []).slice(0, 5).reduce((a, l) => a + (l.size || 0), 0);
    const total = bidVol + askVol;
    // Only predict on a two-sided book; one-sided books produce fake 95% reads
    if (ob.yesPct() == null || !(bidVol > 0) || !(askVol > 0)) { el.classList.add('hidden'); return; }

    const imbalance = (bidVol - askVol) / total;
    predImbalance = imbalance;
    const features = buildFeatures(imbalance);
    const raw = modelProb(currentSeries, features);
    predUp = predUp == null ? raw : predUp + 0.3 * (raw - predUp);

    // Keep the previous direction until the smoothed odds clearly flip
    if (predSide === 0) predSide = predUp >= 0.5 ? 1 : -1;
    else if (predSide > 0 && predUp < 0.47) predSide = -1;
    else if (predSide < 0 && predUp > 0.53) predSide = 1;

    const up = predSide > 0;
    const pct = Math.round((up ? predUp : 1 - predUp) * 100);

    // Ignore weak reads: 55% and below are not actionable and are not logged.
    if (pct <= PRED_MIN_PCT) {
      predConfident = false;
      el.classList.add('hidden');
      return;
    }
    predConfident = true;

    el.textContent = `${pct}% ${up ? 'spike' : 'drop'}`;
    el.className = 'pred-bulb ' + (up ? 'up' : 'down');

    const yesPct = ob.yesPct();
    if (yesPct != null && yesPct >= 25 && yesPct <= 30) el.classList.add('dip');
    if (Date.now() < lastMissUntil) el.classList.add('miss');
    el.title = `${pct}% ${up ? 'spike' : 'drop'} · top-5 flow ${Math.round(imbalance * 100)}% · YES 60s ${features.yesMom >= 0 ? '+' : ''}${features.yesMom.toFixed(2)} · spot 60s ${features.refMom >= 0 ? '+' : ''}${features.refMom.toFixed(2)}`;

    let anchorSeries = binanceLine;
    let anchorPrice = binancePrice;
    let anchorTime = binancePrices.length ? binancePrices[binancePrices.length - 1].time : null;
    if (chartMode === 'candles' && candlesSeries && yesCandles.length) {
      const lastC = yesCandles[yesCandles.length - 1];
      anchorSeries = candlesSeries;
      anchorPrice = lastC.close;
      anchorTime = lastC.time;
    }
    if (!anchorSeries) { el.classList.add('hidden'); return; }
    const y = anchorSeries.priceToCoordinate(anchorPrice);
    if (y == null) { el.classList.add('hidden'); return; }

    let x = anchorTime != null ? chart.timeScale().timeToCoordinate(anchorTime) : null;
    if (x == null) x = chartContainer.clientWidth - 80;

    el.classList.remove('hidden');
    // Sit just left of the live tip, fully inside the plot pane.
    placeOverlay(el, x - 6, y);
  }

  // Snapshot the current call every 5s (pending outcomes are scored later).
  function predTick() {
    if (!windowInfo || binancePrice == null || predUp == null) return;
    const now = Date.now();
    const last = predModel.pending[predModel.pending.length - 1];
    if (predConfident && (!last || now - last.t >= 5000)) {
      predModel.pending.push({
        t: now,
        series: currentSeries,
        rule: getActiveRule(),
        pUp: predUp,
        imbalance: predImbalance,
        feats: buildFeatures(predImbalance),
        ref: binancePrice,
        yesPct: orderbook ? orderbook.yesPct() : null,
        win: windowInfo && windowInfo.ticker ? windowInfo.ticker : currentTicker,
        min: windowInfo && windowInfo.startMs
          ? +Math.max(0, Math.min(14.99, (now - windowInfo.startMs) / 60000)).toFixed(2) : null,
        modelV: (predModel.modelApplied && predModel.modelApplied[currentSeries]) || 0,
      });
      if (predModel.pending.length > 24) predModel.pending.shift();
      savePredModel();
    }
    scorePredictions();
  }

  // ========== Reference price feeds (BRTI proxy) ==========
  // Kalshi's 15m crypto markets settle on CF Benchmarks' Real Time Index
  // (BRTI for BTC, ETHUSDRTI, SOLUSDRTI): the simple average of the 60
  // one-second prints before the close. The licensed real-time index has no
  // public feed, but it is built from a basket of major exchanges — so we
  // average Coinbase + Kraken + Bitstamp and keep a rolling 60-second average
  // that mirrors the settlement calculation.
  const REF_FEEDS = {
    'BTC-USD': { label: 'BTC', coinbase: 'BTC-USD', kraken: 'XBT/USD', bitstamp: 'btcusd' },
    'ETH-USD': { label: 'ETH', coinbase: 'ETH-USD', kraken: 'ETH/USD', bitstamp: 'ethusd' },
    'SOL-USD': { label: 'SOL', coinbase: 'SOL-USD', kraken: 'SOL/USD', bitstamp: 'solusd' },
  };

  let refSources = {};
  let refSamples = [];
  let refSockets = [];
  let refGeneration = 0;
  let lastRefRender = 0;

  function closeRefFeeds() {
    refGeneration++;
    refSockets.forEach(ws => { try { ws.close(); } catch (_) {} });
    refSockets = [];
    refSources = {};
    refSamples = [];
  }

  function refComposite() {
    const now = Date.now();
    const live = Object.values(refSources)
      .filter(s => s && now - s.at < 90000)
      .map(s => s.price);
    if (!live.length) return null;
    return live.reduce((a, b) => a + b, 0) / live.length;
  }

  function refAverage60() {
    const cutoff = Date.now() - 60000;
    refSamples = refSamples.filter(s => s.at >= cutoff);
    if (!refSamples.length) return null;
    return refSamples.reduce((a, s) => a + s.price, 0) / refSamples.length;
  }

  function onRefPrice(source, price) {
    if (!isFinite(price)) return;
    refSources[source] = { price, at: Date.now() };
    const tickPrice = refComposite();
    if (tickPrice != null) onSpot(tickPrice); // every tick, before the UI throttle

    // Throttle UI updates; feeds can print dozens of trades per second
    const nowMs = Date.now();
    if (nowMs - lastRefRender < 250) return;
    lastRefRender = nowMs;

    const composite = refComposite();
    if (composite == null) return;

    binancePrice = composite;
    binancePriceEl.textContent = composite.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    refSamples.push({ at: nowMs, price: composite });

    const nowSec = Math.floor(nowMs / 1000);
    if (binancePrices.length && binancePrices[binancePrices.length - 1].time === nowSec) {
      binancePrices[binancePrices.length - 1].value = composite;
    } else {
      binancePrices.push({ time: nowSec, value: composite });
      if (binancePrices.length > MAX_POINTS) binancePrices.shift();
    }
    binanceLine.setData(binancePrices);

    renderTargetLine();
    renderPrediction(orderbook);
  }

  function openRefSocket(url, subscribe, pick, source) {
    const gen = refGeneration;
    let attempt = 0;

    const connect = () => {
      if (gen !== refGeneration) return;
      let ws;
      try { ws = new WebSocket(url); } catch (_) { return; }
      refSockets.push(ws);

      ws.onopen = () => {
        attempt = 0;
        try { ws.send(subscribe()); } catch (_) {}
      };

      ws.onmessage = (event) => {
        try {
          const p = pick(JSON.parse(event.data));
          if (p != null) onRefPrice(source, parseFloat(p));
        } catch (_) {}
      };

      ws.onerror = () => { try { ws.close(); } catch (_) {} };

      ws.onclose = () => {
        refSockets = refSockets.filter(x => x !== ws);
        if (gen !== refGeneration) return;
        attempt += 1;
        setTimeout(connect, Math.min(15000, 1500 * attempt));
      };
    };

    connect();
  }

  function startRefFeeds(productId) {
    closeRefFeeds();
    binancePrice = null;

    const cfg = REF_FEEDS[productId];
    binancePriceEl.textContent = (cfg ? cfg.label : 'REF') + ' —';
    if (!cfg) return;

    // Coinbase Exchange (public ticker)
    openRefSocket(
      'wss://ws-feed.exchange.coinbase.com',
      () => JSON.stringify({ type: 'subscribe', product_ids: [cfg.coinbase], channels: ['ticker'] }),
      (m) => (m.type === 'ticker' && m.product_id === cfg.coinbase ? m.price : null),
      'coinbase'
    );

    // Bitstamp
    const bsChannel = 'live_trades_' + cfg.bitstamp;
    openRefSocket(
      'wss://ws.bitstamp.net',
      () => JSON.stringify({ event: 'bts:subscribe', data: { channel: bsChannel } }),
      (m) => (m.event === 'trade' && m.channel === bsChannel && m.data ? m.data.price : null),
      'bitstamp'
    );

    // Kraken
    openRefSocket(
      'wss://ws.kraken.com',
      () => JSON.stringify({ event: 'subscribe', pair: [cfg.kraken], subscription: { name: 'ticker' } }),
      (m) => (Array.isArray(m) && m[2] === 'ticker' && m[3] === cfg.kraken && m[1] ? m[1].c[0] : null),
      'kraken'
    );
  }

  function renderTargetLine() {
    if (!windowInfo || windowInfo.target == null) {
      windowTargetEl.textContent = 'Target: —';
      windowTargetEl.className = 'win-target';
      return;
    }

    let text = `Target: $${windowInfo.target.toLocaleString()}`;
    const avg = refAverage60();
    if (avg != null) {
      const diff = avg - windowInfo.target;
      const sign = diff >= 0 ? '+' : '−';
      text += ` · 60s ${sign}$${Math.abs(diff).toFixed(2)}`;
      windowTargetEl.className = 'win-target ' + (diff >= 0 ? 'up' : 'down');
    } else {
      windowTargetEl.className = 'win-target';
    }
    windowTargetEl.textContent = text;
  }

  // ========== Kalshi data ==========
  // Pull the current window's 1-minute candles from Kalshi and merge them with
  // what is already on the chart. This gives the graph its "past → now" even on
  // a fresh refresh, and fills the candlestick series with real OHLC.
  async function backfillHistory(w) {
    if (!w || !w.ticker) return;
    try {
      const endMs = Date.now();
      const startMs = w.startMs || (w.closeMs - 15 * 60 * 1000);
      const candles = await fetchCandlesticks(currentSeries, w.ticker, startMs, endMs);
      if (!candles.length) return;

      const byTime = new Map(yesCandles.map(c => [c.time, c]));
      for (const c of candles) byTime.set(c.time, c);
      yesCandles = [...byTime.values()].sort((a, b) => a.time - b.time).slice(-CANDLE_MAX);

      // Seed the line series from candle closes for any minute we don't have.
      const haveMinute = new Set(yesPrices.map(p => Math.floor(p.time / 60)));
      let added = 0;
      for (const c of candles) {
        if (haveMinute.has(Math.floor(c.time / 60))) continue;
        yesPrices.push({ time: c.time, value: +c.close.toFixed(2) });
        noPrices.push({ time: c.time, value: +(100 - c.close).toFixed(2) });
        haveMinute.add(Math.floor(c.time / 60));
        added++;
      }
      if (added) {
        yesPrices.sort((a, b) => a.time - b.time);
        noPrices.sort((a, b) => a.time - b.time);
      }
      applySeriesData();
      saveHist(true);
    } catch (e) {
      console.error('backfill error', e);
    }
  }

  async function loadMarketWindow() {
    try {
      const wins = await fetchOpenMarkets(currentSeries, 20);
      if (wins.length === 0) {
        // No live 15m window right now. Show the last closed window so the
        // graph still has real data, but never treat it as tradeable.
        const nextOpen = await nextMarketOpenLabel();
        const suffix = nextOpen ? ' — next opens ' + nextOpen : '';
        const last = await fetchLastClosedWindow();
        const message = 'No active ' + currentSeries + ' market' + suffix +
          (last ? ' — showing last closed window' : ' — retrying…');
        setStatus(false, 'No active market');
        setChartEmpty(message);
        if (posHintEl) posHintEl.textContent = message;
        if (last) {
          currentTicker = last.ticker;
          windowInfo = last;
          marketIsLive = false;
          predUp = null;
          predSide = 0;
          currentSymbolEl.textContent = currentSeries.slice(2, 5) + ' 15m';
          currentSymbolEl.title = last.ticker + ' (last closed, read-only)';
          renderTargetLine();
          applyWindowLines();
          setWindowTarget(last);
          await backfillHistory(last);
          pruneCandles();
          if (chartMode === 'candles' && (!currentZoom || currentZoom === 'fit')) applySessionRange(true);
          else applyZoom(currentZoom);
        } else {
          currentTicker = null;
          windowInfo = null;
          marketIsLive = false;
        }
        setTimeout(loadMarketWindow, 15000);
        return;
      }
      setChartEmpty('');
      marketIsLive = true;
      const w = wins[0];
      currentTicker = w.ticker;
      windowInfo = w;
      predUp = null;
      predSide = 0;
      currentSymbolEl.textContent = currentSeries.slice(2, 5) + ' 15m';
      currentSymbolEl.title = w.ticker;

      renderTargetLine();

      // Dip bands + dashed yellow target line, then restore the window's history
      // from Kalshi so a refresh does not start with an empty graph.
      applyWindowLines();
      setWindowTarget(w);

      await backfillHistory(w);
      pruneCandles();
      refreshTactics(); // early-image compare needs the fresh first-3m candles
      if (chartMode === 'candles' && (!currentZoom || currentZoom === 'fit')) applySessionRange(true);
      else applyZoom(currentZoom);
      await poll();
      saveHist(true);
    } catch (e) {
      console.error('loadMarketWindow error', e);
      setStatus(false, e.message || 'Market load failed');
    }
  }

  async function poll() {
    if (!currentTicker) return;
    if (!marketIsLive) {
      setStatus(false, 'No active market');
      return;
    }

    // Roll into the next 15m window once the current one closes
    if (windowInfo && Date.now() > windowInfo.closeMs) {
      const nowMs = Date.now();
      if (nowMs - lastRolloverAt > 5000) {
        lastRolloverAt = nowMs;
        await loadMarketWindow();
      }
      return;
    }

    try {
      const ob = await fetchOrderbook(currentTicker);
      orderbook = ob;

      const yesPct = ob.yesPct();
      const noPct = ob.noPct();

      yesPctEl.textContent = yesPct != null ? yesPct.toFixed(1) : '—';
      noPctEl.textContent = noPct != null ? noPct.toFixed(1) : '—';
      yesPctEl.className = 'kp yes' + (yesPct != null && yesPct < 35 ? ' alert' : '');
      noPctEl.className = 'kp no' + (noPct != null && noPct < 35 ? ' alert' : '');

      // Payout multiplier: a contract priced at p cents pays 100 -> 100/p.
      yesMultEl.textContent = yesPct != null && yesPct > 0 ? '×' + (100 / yesPct).toFixed(2) : '—';
      noMultEl.textContent = noPct != null && noPct > 0 ? '×' + (100 / noPct).toFixed(2) : '—';

      // YES% / NO% chart points (right scale)
      const nowSec = Math.floor(Date.now() / 1000);
      if (yesPct != null) {
        if (yesPrices.length && yesPrices[yesPrices.length - 1].time === nowSec) {
          yesPrices[yesPrices.length - 1].value = yesPct;
        } else {
          yesPrices.push({ time: nowSec, value: yesPct });
          if (yesPrices.length > MAX_POINTS) yesPrices.shift();
        }
        if (yesLine) yesLine.setData(yesPrices);

        // Candlestick bucket for the current bar (1m default, 5s progression when enabled)
        const bucketSec = (typeof candleBucketSec === 'function') ? candleBucketSec() : 60;
        const bucket = Math.floor(nowSec / bucketSec) * bucketSec;
        const lastC = yesCandles[yesCandles.length - 1];
        const liveVol = totalOrderVolumeLive(ob);
        let newBucket = false;
        if (lastC && lastC.time === bucket) {
          lastC.high = Math.max(lastC.high, yesPct);
          lastC.low = Math.min(lastC.low, yesPct);
          lastC.close = yesPct;
          // keep the larger known volume (backfill/API volume wins over live estimate)
          if (liveVol > 0) lastC.volume = Math.max(Number(lastC.volume) || 0, liveVol);
        } else {
          yesCandles.push({ time: bucket, open: yesPct, high: yesPct, low: yesPct, close: yesPct, volume: liveVol });
          if (yesCandles.length > CANDLE_MAX) yesCandles.shift();
          newBucket = true;
        }
        // Session view: drop candles that belong to earlier windows.
        const beforeLen = yesCandles.length;
        pruneCandles();
        const pruned = yesCandles.length !== beforeLen;
        if (candlesSeries) candlesSeries.setData(yesCandles);
        if (volumeSeries) volumeSeries.setData(volumeData());
        updateCandleLinings();
        if (chartMode === 'candles' && (pruned || newBucket) && (!currentZoom || currentZoom === 'fit')) applySessionRange(true);
        if (typeof renderCandleVolumeUi === 'function') renderCandleVolumeUi();
      }
      if (noPct != null) {
        if (noPrices.length && noPrices[noPrices.length - 1].time === nowSec) {
          noPrices[noPrices.length - 1].value = noPct;
        } else {
          noPrices.push({ time: nowSec, value: noPct });
          if (noPrices.length > MAX_POINTS) noPrices.shift();
        }
        if (noLine) noLine.setData(noPrices);
      }

      // Window timer
      if (windowInfo) {
        const remaining = Math.max(0, windowInfo.closeMs - Date.now());
        const mins = Math.floor(remaining / 60000);
        const secs = Math.floor((remaining % 60000) / 1000);
        windowTimerEl.textContent = `Window: ${mins}m ${secs}s left`;

        const inWindow = yesPrices.filter(p => p.time * 1000 >= windowInfo.startMs);
        // Track the dip AND the recovery peak on BOTH sides. YES uses the raw
        // YES% series; NO is the reverse side (100 − YES), so a market flip
        // produces a real NO dip instead of only the YES high-water mark.
        const dipPeak = (series) => {
          if (!series.length) return null;
          let low = Infinity;
          let lowAt = -1;
          for (let i = 0; i < series.length; i++) {
            if (series[i].value < low) { low = series[i].value; lowAt = i; }
          }
          let peak = series[series.length - 1].value;
          for (let i = lowAt + 1; i < series.length; i++) {
            if (series[i].value > peak) peak = series[i].value;
          }
          return { low, peak };
        };
        const yesSide = dipPeak(inWindow);
        const noSide = dipPeak(inWindow.map(p => ({ time: p.time, value: 100 - p.value })));
        const fmtDip = (d) => (d ? `${d.low.toFixed(1)}→${d.peak.toFixed(1)}` : '—');
        // The cheap/active side (below 50%) gets the ▸ marker.
        const activeSide = yesPct != null && yesPct < 50 ? 'YES' : 'NO';
        windowDipEl.textContent =
          `Dip ${activeSide === 'YES' ? '▸' : ''}YES ${fmtDip(yesSide)} · ` +
          `${activeSide === 'NO' ? '▸' : ''}NO ${fmtDip(noSide)}`;
        windowDipEl.title =
          `YES low ${yesSide ? yesSide.low.toFixed(1) : '—'}% → peak ${yesSide ? yesSide.peak.toFixed(1) : '—'}% · ` +
          `NO low ${noSide ? noSide.low.toFixed(1) : '—'}% → peak ${noSide ? noSide.peak.toFixed(1) : '—'}%`;
      }

      renderOrderbook(ob);
      renderWatch(ob);
      if (windowInfo) onBook(currentTicker, yesPct, (windowInfo.closeMs - Date.now()) / 1000, windowInfo.target);
      renderPrediction(ob);
      renderPairAlert(ob);
      renderPosition();
      predTick();

      if (windowInfo) {
        // Reset the per-window wrong-prediction counter when the 15m ticker rolls.
        if (predWrongWindowTicker !== windowInfo.ticker) {
          predWrongWindowTicker = windowInfo.ticker;
          predWrongThisWindow = 0;
        }

        const rule = getActiveRule();
        const trade = (rule === 'trade') ? tradeRuleDecision(ob) : null;
        const ruleEl = document.getElementById('rule-status');
        if (ruleEl) {
          if (rule === 'trade') ruleEl.textContent = `Rule: Trade rule (active) - ${trade.reason}`;
          else ruleEl.textContent = 'Rule: Scalp rule (active) - dip/scalp signals';
        }

        const minuteCooldownUntil = Math.max(scalpCooldownUntil, scalpTradeCooldownUntil());
        const inCooldown = Date.now() < minuteCooldownUntil;
        const vol = volumeSignal(ob);
        if (rule === 'trade') {
          // Trade rule: predict settlement from first 3 candles + resting orders.
          // Scalp entries are paused while this rule is active.
          onQuote(ob.bestYesBid, ob.bestYesAsk, windowInfo, { noEntry: `paused (Trade rule active) - ${trade.reason}`, holdToSettlement: true, tradeType: 'settlement', patternBias: Tactics.currentBias(currentSeries) });
          onLiveQuote(ob.bestYesBid, 0, windowInfo, { allowEntry: false, signedIn: liveSignedIn(), ruleName: 'Trade rule', patternBias: Tactics.currentBias(currentSeries) }); // no new buys; still manage open position
          } else {
            // Scalp rule: watch order volume min + resting book + graph direction to avoid false readings.
            const book = restingBookLean(ob);
            const gdir = graphDirectionUp();
            const bookOk = book.total > 0 ? book.ratio >= 0.45 : false;
            const dirOk = gdir.up || (gdir.flat && book.ratio >= 0.55);
            let noEntry = null;
            if (!vol.over) noEntry = `paused (low order volume ${vol.vol}<${vol.min}) - false-reading risk`;
            else if (!bookOk) noEntry = `paused (resting book weak YES ${(book.ratio*100).toFixed(0)}% / asks ${(100-book.ratio*100).toFixed(0)}%)`;
            else if (!dirOk) noEntry = `paused (graph direction ${gdir.delta>=0?'+':''}${gdir.delta.toFixed(2)} not up)`;
            onQuote(ob.bestYesBid, ob.bestYesAsk, windowInfo, { cooldownUntil: minuteCooldownUntil, noEntry, patternBias: Tactics.currentBias(currentSeries) });
          }

          const ruleEl2 = document.getElementById('rule-status');
          if (ruleEl2 && rule === 'scalp') {
            ruleEl2.textContent = `Rule: Scalp rule (active) - book+direction+vol | ${vol.over ? 'VOL+ ' : 'VOL- '}${vol.vol}/${vol.min}${vol.over ? '' : ' (low vol risk)'} `;
            ruleEl2.style.color = vol.over ? '#00c853' : '#8b0000';
            if (!vol.over) showFalseReading(`Low order volume ${vol.vol}/${vol.min} - false-reading risk`, 'vol');
            else if (!bookOk) showFalseReading(`Resting book weak (${(book.ratio*100).toFixed(0)}% YES bids) - false-reading risk`, 'book');
            else if (!dirOk) showFalseReading(`Graph direction not up (${gdir.delta>=0?'+':''}${gdir.delta.toFixed(2)}) - false-reading risk`, 'dir');
            else clearFalseReading();
          } else if (ruleEl2 && rule === 'trade') {
            ruleEl2.style.color = (trade && trade.vol && trade.vol.over) ? '#00c853' : '#8b0000';
            if (trade && trade.vol && !trade.vol.over) showFalseReading(`Trade rule: low order volume ${trade.vol.vol}/${trade.vol.min} - false-reading risk`, 'trade-vol');
            else clearFalseReading();
          }

          if (rule === 'scalp' && inCooldown) {
            // Keep managing open positions during cooldown; block only new entries.
            onQuote(ob.bestYesBid, ob.bestYesAsk, windowInfo, { cooldownUntil: minuteCooldownUntil, noEntry: 'cooldown active', patternBias: Tactics.currentBias(currentSeries) });
            onLiveQuote(ob.bestYesBid, 0, windowInfo, { allowEntry: false, signedIn: liveSignedIn(), ruleName: 'Scalp rule', patternBias: Tactics.currentBias(currentSeries) }); // keep stop/target active in cooldown
            const left = Math.max(1, Math.ceil((minuteCooldownUntil - Date.now()) / 1000));
            const el = document.getElementById('bot-status');
            if (el && !/holding/.test(el.textContent || '')) {
              const reason = (Date.now() < scalpCooldownUntil) ? '3 wrong predictions' : '1 trade/min scalp rule';
              el.textContent = `Paper bot: cooldown ${left}s (${reason}) - retrying.`;
            }
          } else if (rule === 'scalp') {
            const book = restingBookLean(ob);
            const gdir = graphDirectionUp();
            const bookOk = book.total > 0 ? book.ratio >= 0.45 : false; // resting YES bids not overwhelmed by resting asks
            const dirOk = gdir.up || (gdir.flat && book.ratio >= 0.55); // direction point up, or flat only with stronger resting bids
            const canEnter = vol.over && !inCooldown && bookOk && dirOk;
            onLiveQuote(ob.bestYesBid, ob.bestYesAsk, windowInfo, { allowEntry: canEnter, signedIn: liveSignedIn(), ruleName: 'Scalp rule', patternBias: Tactics.currentBias(currentSeries) });
            // Don't emit scalp dip entries when volume/book/graph direction disagree (false-reading guard).
            const signal = canEnter ? scalpEngine.tick(ob, windowInfo, { graphDir: gdir, book }) : null;
            const el = document.getElementById('bot-status');
            if (!vol.over) {
              if (el && !/holding|cooldown/.test(el.textContent || '')) {
                el.textContent = `Paper bot: low volume ${vol.vol}/${vol.min} - waiting (false-reading guard).`;
              }
            } else if (!bookOk) {
              if (el && !/holding|cooldown/.test(el.textContent || '')) {
                el.textContent = `Paper bot: resting book weak (YES bids ${(book.ratio*100).toFixed(0)}% / asks ${(100-book.ratio*100).toFixed(0)}%) - waiting.`;
              }
            } else if (!dirOk) {
              if (el && !/holding|cooldown/.test(el.textContent || '')) {
                const d = gdir.delta >= 0 ? '+' : '';
                el.textContent = `Paper bot: graph direction ${d}${gdir.delta.toFixed(2)} (not up) - waiting for direction point up.`;
              }
            }
            if (signal) {
              showScalpBanner(signal);
              renderScalpList();
            }
          }
        }

      const changed = scalpEngine.updateSignals(yesPct);
      if (changed.length) renderScalpList();

      lastUpdateEl.textContent = new Date().toLocaleTimeString();
      setStatus(true, 'Live');
      saveHist();
    } catch (e) {
      console.error('poll error', e);
      setStatus(false, 'Poll error');
    }
  }

  function setStatus(online, label) {
    connectionStatus.textContent = (online ? '● ' : '● ') + (label || (online ? 'Live' : 'Offline'));
    connectionStatus.className = 'status ' + (online ? 'online' : 'offline');
  }

  // ========== Resting orders + distance to target ==========
  function renderWatch(ob) {
    const bids = (ob.yesBids || []).map(l => ({ price: l.price, size: l.size }));
    const asks = (ob.noBids || []).map(l => ({ price: 100 - l.price, size: l.size }));
    const top = (list) => list.slice(0, 5).reduce((sum, l) => sum + l.size, 0);
    const wall = (list) => list.slice(0, 10).reduce((m, l) => (!m || l.size > m.size ? l : m), null);
    const k = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n)));
    const show = (id, text) => { document.getElementById(id).textContent = text; };
    const b = top(bids), a = top(asks);
    const share = b + a > 0 ? (b / (b + a)) * 100 : 50;
    const bw = wall(bids), aw = wall(asks);
    show('rest-bid', `YES bids ${k(b)}`);
    show('rest-ask', `${k(a)} YES asks`);
    document.getElementById('rest-fill').style.width = share + '%';
    show('rest-walls', bw && aw
      ? `Biggest: bid ${bw.price.toFixed(0)}c (${k(bw.size)}), ask ${aw.price.toFixed(0)}c (${k(aw.size)})`
      : 'Biggest: —');

    let gap = 'To target: —';
    if (windowInfo && windowInfo.target != null && binancePrice != null) {
      const diff = binancePrice - windowInfo.target;
      const mins = Math.max(0, windowInfo.closeMs - Date.now()) / 60000;
      const digits = currentSeries === 'KXSOL15M' ? 3 : 0;
      gap = `Spot ${diff >= 0 ? '+' : '−'}$${Math.abs(diff).toFixed(digits)} vs target`;
      if (mins >= 0.5) gap += `, $${(Math.abs(diff) / mins).toFixed(digits || 1)} per min left`;
    }
    show('rest-gap', gap);
  }

  // ========== Orderbook render ==========
  function renderOrderbook(ob) {
    obYesBids.innerHTML = '';
    (ob.yesBids || []).slice(0, 8).forEach(l => {
      obYesBids.insertAdjacentHTML('beforeend', `
        <div class="ob-row bid">
          <span class="price">${l.price.toFixed(1)}c</span>
          <span class="size">${l.size}</span>
          <div class="ob-bar" style="width:${Math.min(100, (l.size / Math.max(1, ob.yesBids[0]?.size || 1)) * 100)}%"></div>
        </div>
      `);
    });

    obYesAsks.innerHTML = '';
    (ob.noBids || []).slice(0, 8).forEach(l => {
      const yesAsk = 100 - l.price;
      obYesAsks.insertAdjacentHTML('beforeend', `
        <div class="ob-row ask">
          <span class="price">${yesAsk.toFixed(1)}c</span>
          <span class="size">${l.size}</span>
          <div class="ob-bar ask" style="width:${Math.min(100, (l.size / Math.max(1, ob.noBids[0]?.size || 1)) * 100)}%"></div>
        </div>
      `);
    });

    obBestYesBid.textContent = ob.bestYesBid != null ? ob.bestYesBid.toFixed(1) + 'c' : '—';
    obBestYesAsk.textContent = ob.bestYesAsk != null ? ob.bestYesAsk.toFixed(1) + 'c' : '—';
    obMid.textContent = ob.mid != null ? ob.mid.toFixed(2) + 'c' : '—';
    obSpread.textContent = ob.spread != null ? ob.spread.toFixed(2) + 'c' : '—';
  }

  // ========== Position calculator + sell alert ==========
  // You type the fill % you actually got, pick the side, and the panel shows
  // net P&L after Kalshi taker fees on BOTH legs. When the position is at risk
  // (stop, reversal, profit give-back, last 4 min) the page flickers green and
  // a sell banner appears. If the market recovers instead of dropping, the
  // alert is cancelled automatically and the page flickers red (false alarm).
  function posMarkPct(ob) {
    if (!ob) return null;
    return posSide === 'yes' ? ob.yesPct() : ob.noPct();
  }

  // Executable exit: sell YES at the YES bid; sell NO at (100 − YES ask).
  function posExitBid(ob) {
    if (!ob) return null;
    if (posSide === 'yes') return ob.bestYesBid != null ? ob.bestYesBid : ob.yesPct();
    return ob.bestYesAsk != null ? 100 - ob.bestYesAsk : ob.noPct();
  }

  function savePosition() {
    try { localStorage.setItem(POS_KEY, JSON.stringify({ pct: posEntry, side: posSide })); } catch (_) {}
  }

  function parseEntryPct(raw) {
    const n = parseFloat(String(raw).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(n)) return null;
    return Math.min(99, Math.max(1, Math.round(n * 10) / 10));
  }

  function hideExitAlert() {
    if (exitAlert) exitAlert.classList.add('hidden');
  }

  function resetExitAlert() {
    posPeakExit = null;
    exitAlertSuppressUntil = 0;
    exitAlertKey = '';
    exitAlertVisibleUntil = 0;
    exitAlertFired = null;
    hideExitAlert();
  }

  function flashScreen(color) {
    if (!exitFlash || !overlayEnabled) return;
    exitFlash.classList.remove('on', 'green', 'red');
    // Restart the CSS animation even if the same colour fires twice.
    void exitFlash.offsetWidth;
    exitFlash.classList.add(color, 'on');
    clearTimeout(exitFlashTimer);
    exitFlashTimer = setTimeout(() => exitFlash.classList.remove('on', 'green', 'red'), 1900);
  }

  function showExitBanner(alert, key, exitBid) {
    if (!exitAlert || !overlayEnabled) return;
    const now = Date.now();
    if (now < exitAlertSuppressUntil) return;

    exitAlert.classList.remove('hidden');
    if (exitAlertTitle) exitAlertTitle.textContent = alert.title;
    if (exitAlertDetail) exitAlertDetail.textContent = alert.detail;
    exitAlertVisibleUntil = now + 15000;

    // One green flicker per condition, then a reminder every 60s while it holds.
    if (key !== exitAlertKey || now - exitFlashAt > 60000) {
      exitAlertKey = key;
      exitFlashAt = now;
      exitAlertFired = {
        key,
        at: now,
        bid: Number.isFinite(exitBid) ? exitBid : null,
        sell: !!alert.sell,
      };
      flashScreen('green');
      noteAlertFired('Alert fired · ' + clockNow());
      try { if (overlayEnabled) navigator.vibrate?.([200, 80, 200]); } catch (_) {}
    }
  }

  // A sell alert fired but the exit price recovered instead of dropping: this
  // was a false alarm, so hide it, flicker red and stay quiet for a minute.
  function markFalseAlarm() {
    exitAlertFired = null;
    exitAlertKey = '';
    exitAlertVisibleUntil = 0;
    hideExitAlert();
    flashScreen('red');
    noteAlertFired('False alarm cleared · ' + clockNow());
    exitAlertSuppressUntil = Date.now() + 60000;
    try { if (overlayEnabled) navigator.vibrate?.(120); } catch (_) {}
  }

  function renderPosition() {
    if (!posPnlEl || !posHintEl) return;
    const entry = posEntry;
    if (entry == null) {
      posPnlEl.textContent = '—';
      posPnlEl.className = 'pos-pnl flat';
      posHintEl.textContent = 'Enter your fill to see net P&L after fees';
      posHintEl.className = 'pos-hint';
      posPnlEl.title = '';
      posPeakExit = null;
      exitAlertFired = null;
      hideExitAlert();
      return;
    }

    const ob = orderbook;
    const mark = posMarkPct(ob);
    const exitBid = posExitBid(ob);
    if (mark == null || exitBid == null) {
      posPnlEl.textContent = '…';
      posPnlEl.className = 'pos-pnl flat';
      posHintEl.textContent = 'Waiting for the order book…';
      posHintEl.className = 'pos-hint';
      return;
    }

    const entryFee = takerFeeCents(entry);
    const exitFee = takerFeeCents(exitBid);
    const net = exitBid - entry - entryFee - exitFee;
    const roi = entry > 0 ? (net / entry) * 100 : 0;

    // Track the best exit since the position was set, to catch profit give-back.
    if (posPeakExit == null || exitBid > posPeakExit) posPeakExit = exitBid;

    // Break-even exit price: exit − entry − entry fee − exit fee = 0
    let be = entry + entryFee;
    for (let i = 0; i < 12; i++) be = entry + entryFee + takerFeeCents(be);
    be = Math.min(99.9, Math.max(0, be));

    const now = Date.now();
    let minutesIn = null;
    let secsLeft = null;
    if (windowInfo) {
      minutesIn = (now - windowInfo.startMs) / 60000;
      secsLeft = (windowInfo.closeMs - now) / 1000;
    }

    const against = posSide === 'yes' ? predSide < 0 : predSide > 0;
    const reversalFlow = predConfident && against;
    const lastFour = secsLeft != null && secsLeft <= 240;
    const giveBack = posPeakExit - exitBid >= 8;

    let hint = '';
    let cls = '';
    let alert = null;

    if (exitBid >= 90) {
      hint = `Target hit — cash +${net.toFixed(1)}c/sh`;
      cls = 'good';
      alert = { title: 'Cash out — target hit', detail: `${posSide.toUpperCase()} ${exitBid.toFixed(1)}% · +${net.toFixed(1)}c/sh after fees. Lock it in.` };
    } else if (exitBid <= 20) {
      hint = `Stop zone — cut loss ${net.toFixed(1)}c/sh`;
      cls = 'bad';
      alert = { title: 'Cut the loss', sell: true, detail: `${posSide.toUpperCase()} ${exitBid.toFixed(1)}% · ${net.toFixed(1)}c/sh. Stop zone hit.` };
    } else if (reversalFlow && net <= 0) {
      hint = `Reversal flip — cash ${net.toFixed(1)}c/sh`;
      cls = 'bad';
      alert = { title: 'Reversal — sell off', sell: true, detail: `Model flipped against your ${posSide.toUpperCase()} · ${net.toFixed(1)}c/sh. Exit before it drops more.` };
    } else if (giveBack && net > 0) {
      hint = `Off the peak — lock +${net.toFixed(1)}c/sh`;
      cls = 'good';
      alert = { title: 'Lock the profit', sell: true, detail: `${posSide.toUpperCase()} fell ${(posPeakExit - exitBid).toFixed(1)}c from its peak · still +${net.toFixed(1)}c/sh.` };
    } else if (reversalFlow && net > 0) {
      hint = `Reversal warning — lock +${net.toFixed(1)}c/sh`;
      cls = 'warn';
      alert = { title: 'Reversal warning', sell: true, detail: `Model flipped against your ${posSide.toUpperCase()} · +${net.toFixed(1)}c/sh. Consider cashing.` };
    } else if (minutesIn != null && minutesIn >= 3 && minutesIn <= 8 && exitBid <= entry * 0.55) {
      hint = 'Lost 45% — re-check / cash';
      cls = 'bad';
      alert = { title: 'Bid lost 45%', sell: true, detail: `${posSide.toUpperCase()} ${exitBid.toFixed(1)}% vs entry ${entry.toFixed(1)}% · ${net.toFixed(1)}c/sh. Cash the remainder.` };
    } else if (lastFour) {
      hint = 'Last 4 min — no new bids, manage exit';
      cls = 'warn';
      alert = { title: 'Last 4 minutes', sell: true, detail: `${posSide.toUpperCase()} ${exitBid.toFixed(1)}% · ${net >= 0 ? '+' : ''}${net.toFixed(1)}c/sh. No new bids — cash or hold to settle.` };
    } else if (net > 0) {
      hint = `Hold to 90% — now +${net.toFixed(1)}c/sh (BE ${be.toFixed(1)}%)`;
      cls = 'good';
    } else {
      hint = `Hold — ${net.toFixed(1)}c/sh, need ${be.toFixed(1)}% to break even`;
      cls = 'warn';
    }

    posPnlEl.textContent = `${net >= 0 ? '+' : ''}${net.toFixed(1)}c/sh · ${roi >= 0 ? '+' : ''}${roi.toFixed(0)}%`;
    posPnlEl.className = 'pos-pnl ' + (net > 0.05 ? 'up' : net < -0.05 ? 'down' : 'flat');
    posHintEl.textContent = hint;
    posHintEl.className = 'pos-hint ' + cls;
    posPnlEl.title = `Entry ${entry.toFixed(1)}% ${posSide.toUpperCase()} · now ${mark.toFixed(1)}% (sell ${exitBid.toFixed(1)}%) · entry fee ${entryFee.toFixed(2)}c · exit fee ${exitFee.toFixed(2)}c · peak ${posPeakExit.toFixed(1)}%`;

    // Don't fire an alert while the user is still typing the fill.
    const allowAlert = document.activeElement !== entryPctInput;
    const alertKey = alert ? `${posSide}:${alert.title}` : '';

    // The sell alert that fired is no longer the active condition and the
    // exit price has recovered (>= 3c): flag it as a false alarm.
    if (exitAlertFired && exitAlertFired.sell &&
        alertKey !== exitAlertFired.key &&
        !(alert && alert.sell) &&
        exitAlertFired.bid != null &&
        exitBid >= exitAlertFired.bid + 3) {
      markFalseAlarm();
    }

    if (alert && allowAlert) {
      showExitBanner(alert, alertKey, exitBid);
    } else if (!alert && now > exitAlertVisibleUntil) {
      if (exitAlertKey) exitAlertKey = '';
      hideExitAlert();
    }
  }

  // Restore the saved fill + side.
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (saved && Number.isFinite(saved.pct)) posEntry = Math.min(99, Math.max(1, saved.pct));
    if (saved && (saved.side === 'yes' || saved.side === 'no')) posSide = saved.side;
  } catch (_) {}
  if (entryPctInput && posEntry != null) entryPctInput.value = String(posEntry);
  posSideBtns.forEach(btn => btn.classList.toggle('active', btn.dataset.side === posSide));

  if (entryPctInput) {
    entryPctInput.addEventListener('input', () => {
      posEntry = parseEntryPct(entryPctInput.value);
      posPeakExit = null;
      exitAlertSuppressUntil = 0;
      exitAlertKey = '';
      savePosition();
      renderPosition();
    });
    entryPctInput.addEventListener('change', () => {
      posEntry = parseEntryPct(entryPctInput.value);
      if (entryPctInput.value.trim() !== '') {
        entryPctInput.value = posEntry == null ? '' : String(posEntry);
      } else {
        entryPctInput.value = '';
      }
      resetExitAlert();
      savePosition();
      renderPosition();
    });
  }

  posSideBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      posSide = btn.dataset.side === 'no' ? 'no' : 'yes';
      posSideBtns.forEach(b => b.classList.toggle('active', b === btn));
      resetExitAlert();
      savePosition();
      renderPosition();
    });
  });

  renderPosition();

  // ========== Scalp signals ==========
  function showScalpBanner(signal) {
    if (!overlayEnabled) return;
    scalpBanner.classList.remove('hidden');
    scalpTitle.textContent = signal.type + ' Signal';
    scalpDetail.textContent = `YES hit ${signal.entryPct}% at ${signal.minutesIntoWindow}min into window — double dip zone`;
    noteAlertFired('Scalp alert · ' + clockNow());
  }

  scalpDismiss.addEventListener('click', () => {
    scalpBanner.classList.add('hidden');
  });

  // ========== Overlay app card (bottom of Scalp + Trade) ==========
  function clockNow() {
    const d = new Date();
    return d.toTimeString().slice(0, 8);
  }

  function saveOverlaySettings() {
    try {
      localStorage.setItem(OVERLAY_KEY, JSON.stringify({ enabled: overlayEnabled, ticker: overlayTicker }));
    } catch (_) {}
  }

  function setLiveStatus(text, state) {
    if (appLiveText && text) appLiveText.textContent = text;
    if (!appLiveEl) return;
    appLiveEl.classList.toggle('on', state === 'on');
    appLiveEl.classList.toggle('off', state === 'off');
    appLiveEl.classList.toggle('fired', state === 'fired');
  }

  function noteAlertFired(text) {
    if (!overlayEnabled) return;
    setLiveStatus(text, 'fired');
    clearTimeout(liveResetTimer);
    liveResetTimer = setTimeout(() => {
      if (overlayEnabled) setLiveStatus('Live alerts on · listening', 'on');
    }, 20000);
  }

  function syncOverlayUi() {
    clearTimeout(liveResetTimer);
    if (overlayEnabledInput) overlayEnabledInput.checked = overlayEnabled;
    if (overlayTickerSelect) overlayTickerSelect.value = overlayTicker;
    if (overlayTickerNote) overlayTickerNote.textContent = `Alerts follow ${overlayTicker} 15m.`;
    setLiveStatus(
      overlayEnabled ? 'Live alerts on · listening' : 'Overlay alerts paused',
      overlayEnabled ? 'on' : 'off'
    );
  }

  // Keep the card's ticker in step when the chart symbol is switched.
  function syncTickerSelect() {
    const found = Object.keys(TICKER_SERIES).find((k) => TICKER_SERIES[k] === currentSeries);
    if (!found || found === overlayTicker) return;
    overlayTicker = found;
    if (overlayTickerSelect) overlayTickerSelect.value = found;
    if (overlayTickerNote) overlayTickerNote.textContent = `Alerts follow ${found} 15m.`;
    saveOverlaySettings();
  }

  function setInstallStatus(text) {
    if (appInstallStatus) appInstallStatus.textContent = text;
  }

  function isStandalone() {
    try {
      return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    } catch (_) {
      return false;
    }
  }

  async function promptInstall(which) {
    if (isStandalone()) {
      setInstallStatus('Already installed — open it from your home screen.');
      return;
    }
    if (which === 'private' && !authApi.hasAccess()) {
      setInstallStatus('Sign in with active access to install the private overlay.');
      authApi.open();
      return;
    }
    if (installPromptEvent) {
      const ev = installPromptEvent;
      installPromptEvent = null;
      try { ev.prompt(); } catch (_) {}
      try {
        const choice = await ev.userChoice;
        setInstallStatus(choice && choice.outcome === 'accepted'
          ? `${which === 'private' ? 'Private' : 'Public'} overlay installed.`
          : 'Install dismissed — use the browser menu any time.');
      } catch (_) {
        setInstallStatus('Use your browser menu → “Install app”.');
      }
      return;
    }
    setInstallStatus('Use the browser menu → “Install app” / “Add to Home Screen”. iPhone: Share → Add to Home Screen.');
  }

  if (appVersionEl) {
    try {
      const v = new URL(import.meta.url).searchParams.get('v');
      if (v) appVersionEl.textContent = 'v' + v;
    } catch (_) {}
  }

  if (installPublicBtn) installPublicBtn.addEventListener('click', () => promptInstall('public'));
  if (installPrivateBtn) installPrivateBtn.addEventListener('click', () => promptInstall('private'));
  if (appUpdateBtn) {
    appUpdateBtn.addEventListener('click', async () => {
      appUpdateBtn.disabled = true;
      setInstallStatus('Checking for a newer build…');
      try {
        const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      } catch (_) {}
      location.reload();
    });
  }

  
  // MCP ""copy"" buttons (copy the URL / JSON snippet)
  document.querySelectorAll('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-copy-target');
      const el = id && document.getElementById(id);
      const text = el ? (el.innerText || el.textContent || '').trim() : '';
      if (!text) return;
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch (_) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        } catch (_) {}
      }
      const prev = btn.textContent;
      btn.textContent = ok ? 'Copied!' : 'Copy failed';
      setTimeout(() => { btn.textContent = prev; }, 1600);
    });
  });
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPromptEvent = e;
  });
  window.addEventListener('appinstalled', () => {
    installPromptEvent = null;
    setInstallStatus('Overlay installed — launch it from your home screen.');
  });

  if (overlayEnabledInput) {
    overlayEnabledInput.addEventListener('change', () => {
      overlayEnabled = overlayEnabledInput.checked;
      exitAlertKey = '';
      if (!overlayEnabled) hideExitAlert();
      saveOverlaySettings();
      syncOverlayUi();
      renderPosition();
    });
  }

  if (overlayTickerSelect) {
    overlayTickerSelect.addEventListener('change', () => {
      const next = overlayTickerSelect.value;
      if (!TICKER_SERIES[next]) return;
      overlayTicker = next;
      saveOverlaySettings();
      syncOverlayUi();
      const item = document.querySelector(`.dropdown-item[data-series="${TICKER_SERIES[next]}"]`);
      if (item && TICKER_SERIES[next] !== currentSeries) item.click();
    });
  }

  try {
    authApi.onAccess((granted) => {
      if (installPrivateBtn) {
        installPrivateBtn.textContent = granted ? '🔓 Private overlay — install' : '🔒 Private overlay';
      }
    });
  } catch (_) {}

  // Honour the saved default ticker on load (before the chart is created).
  if (TICKER_SERIES[overlayTicker] && TICKER_SERIES[overlayTicker] !== currentSeries) {
    currentSeries = TICKER_SERIES[overlayTicker];
    if (currentSymbolEl) currentSymbolEl.textContent = currentSeries.slice(2, 5) + ' 15m';
  }

  syncOverlayUi();

  // Rule selector (top nav). Only one rule can be active at a time.
  const ruleSelectEl = document.getElementById('rule-select');
  const applyRuleFromSelect = () => {
    const sel = document.getElementById('rule-select');
    if (sel) setActiveRule(sel.value);
  };
  if (ruleSelectEl) {
    ruleSelectEl.value = getActiveRule();
    ruleSelectEl.addEventListener('change', applyRuleFromSelect);
    ruleSelectEl.addEventListener('input', applyRuleFromSelect);
  }
  document.addEventListener('change', (e) => {
    const sel = e.target && e.target.closest ? e.target.closest('#rule-select') : null;
    if (sel) setActiveRule(sel.value);
  });
  syncRuleUi();

  function renderScalpList() {
    const sigs = scalpEngine.getSignals();
    if (sigs.length === 0) {
      scalpList.innerHTML = '<div class="scalp-empty">No scalp signals yet. Keep the chart tab open to collect them.</div>';
      return;
    }

    scalpList.innerHTML = sigs.map(s => {
      const cls = s.status === 'hit-target' ? 'hit' : s.status === 'stopped' ? 'stopped' : 'active';
      const multNum = Number(s.multiplier);
      const mult = s.multiplier != null && isFinite(multNum) ? '×' + multNum.toFixed(2) : '—';
      const pnl = s.pnlCents != null ? (s.pnlCents > 0 ? '+' : '') + s.pnlCents + 'c' : '—';
      const time = new Date(s.entryTime).toLocaleTimeString();
      return `
        <div class="scalp-item ${cls}">
          <div class="scalp-main">
            <div class="scalp-type">${s.type}</div>
            <div class="scalp-meta">${time} · ${s.ticker} · ${s.minutesIntoWindow}min in</div>
          </div>
          <div class="scalp-stats">
            <div class="stat"><span>Entry</span><span class="val">${s.entryPct.toFixed(1)}%</span></div>
            <div class="stat"><span>Mult</span><span class="val">${mult}</span></div>
            <div class="stat"><span>P&L</span><span class="val ${s.pnlCents != null && s.pnlCents > 0 ? 'up' : ''}">${pnl}</span></div>
            <div class="stat pill ${cls}">${s.status}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  scalpEnabledInput.addEventListener('change', (e) => {
    scalpEngine.setEnabled(e.target.checked);
  });

  if (predWrongBtn) predWrongBtn.addEventListener('click', logManualMiss);

  // ========== Kalshi key (scalp/trade tab only; no key sign-in on graph) ==========
  function localStorageKeyPemFallback() {
    try { const raw = localStorage.getItem('kalshi_trade_key_v1'); return raw ? (JSON.parse(raw).pem || '') : ''; } catch (_) { return ''; }
  }
  async function handleKeyFile(file) {
    if (!file) return;
    try {
      renderKeyStatus('Reading key...', 'warn');
      const pem = await file.text();
      const fromName = typeof keyIdFromFilename === 'function' ? keyIdFromFilename(file.name) : '';
      if (fromName && keyIdInput && !keyIdInput.value.trim()) keyIdInput.value = fromName;
      const id = (keyIdInput ? keyIdInput.value.trim() : '') || fromName;
      await setTradingKey(id, pem);
      renderKeyStatus();
      updateTradeStatus();
      if (!id) renderKeyStatus('Key file loaded - enter the API Key ID to enable live trading.', 'warn');
    } catch (e) {
      renderKeyStatus('Key load failed: ' + e.message, 'bad');
    }
  }
  if (keyFileInput) keyFileInput.addEventListener('change', (e) => handleKeyFile(e.target.files && e.target.files[0]));
  if (keyIdInput) keyIdInput.addEventListener('change', async (e) => {
    const id = e.target.value.trim();
    const info = getTradingKeyInfo();
    if (!info.hasKey) { renderKeyStatus(); return; }
    try { await setTradingKey(id, localStorageKeyPemFallback()); renderKeyStatus(); updateTradeStatus(); }
    catch (err) { renderKeyStatus('Key error: ' + err.message, 'bad'); }
  });
  if (keyVerifyBtn) keyVerifyBtn.addEventListener('click', async () => {
    keyVerifyBtn.disabled = true;
    const prev = keyVerifyBtn.textContent;
    keyVerifyBtn.textContent = 'Checking…';
    try {
      const bal = await verifyTradingKey();
      const cents = bal && bal.balance != null ? bal.balance : (bal && bal.portfolio_value != null ? bal.portfolio_value : null);
      const money = cents != null ? `$${(Number(cents) / 100).toFixed(2)}` : 'ok';
      renderKeyStatus('Key verified - balance ' + money, 'ok');
    } catch (e) {
      renderKeyStatus(`Key check failed: ${e.hint || e.message}`, 'bad');
    } finally {
      keyVerifyBtn.disabled = false;
      keyVerifyBtn.textContent = prev;
    }
  });
  if (keyForgetBtn) keyForgetBtn.addEventListener('click', () => {
    clearTradingKey();
    if (keyIdInput) keyIdInput.value = '';
    if (keyFileInput) keyFileInput.value = '';
    try { disarmLiveEngine(); } catch (_) {}
    disarmLiveUi('Key cleared. Live bot disarmed.');
  });

  // ========== Live bot panel (scalp/trade tab) ==========
  const tradeBidMaxInput = document.getElementById('trade-bid-max');
  const tradeDayMaxInput = document.getElementById('trade-day-max');
  const armLiveBtn = document.getElementById('arm-live-btn');
  const emergencyStopBtn = document.getElementById('emergency-stop-btn');
  const resetLimitBtn = document.getElementById('reset-limit-btn');

  const LIVE_LIMITS_KEY = 'kalshi_live_limits_v1';
  const LIVE_DAY_KEY = 'kalshi_live_day_v1';
  // liveArmed state is owned by live.js engine
  let liveDay = { day: new Date().toDateString(), spent: 0 };

  function loadLiveDay() {
    try {
      const d = JSON.parse(localStorage.getItem(LIVE_DAY_KEY) || 'null');
      if (d && d.day === new Date().toDateString()) liveDay = { day: d.day, spent: Number(d.spent) || 0 };
      else liveDay = { day: new Date().toDateString(), spent: 0 };
    } catch { liveDay = { day: new Date().toDateString(), spent: 0 }; }
  }
  function saveLiveDay() { try { localStorage.setItem(LIVE_DAY_KEY, JSON.stringify(liveDay)); } catch {} }
  function loadLiveLimits() {
    try {
      const l = JSON.parse(localStorage.getItem(LIVE_LIMITS_KEY) || 'null');
      if (l) {
        if (tradeBidMaxInput) tradeBidMaxInput.value = String(l.bid ?? 5);
        if (tradeDayMaxInput) tradeDayMaxInput.value = String(l.day ?? 25);
      }
    } catch {}
  }
  function saveLiveLimits() {
    try {
      const bid = Math.max(1, num(tradeBidMaxInput && tradeBidMaxInput.value, 5));
      const day = Math.max(1, num(tradeDayMaxInput && tradeDayMaxInput.value, 25));
      localStorage.setItem(LIVE_LIMITS_KEY, JSON.stringify({ bid, day }));
    } catch {}
  }
  function liveLimits() {
    return {
      bid: Math.max(1, num(tradeBidMaxInput && tradeBidMaxInput.value, 5)),
      day: Math.max(1, num(tradeDayMaxInput && tradeDayMaxInput.value, 25)),
    };
  }
  function num(v, d) { const n = parseFloat(v); return Number.isFinite(n) ? n : d; }
  function liveSignedIn() { try { return !!(authApi && authApi.hasAccess && authApi.hasAccess()); } catch { return false; } }
    function activeRuleName() { return getActiveRule() === 'trade' ? 'Trade rule' : 'Scalp rule'; }
  function scalpTradeCooldownUntil() {
    const last = (typeof getLastPaperEntryAt === 'function') ? getLastPaperEntryAt() : 0;
    return last ? (last + 60000) : 0;
  }

  function renderKeyStatus(msg, cls) {
    if (!keyStatusEl) return;
    const info = typeof getTradingKeyInfo === 'function' ? getTradingKeyInfo() : { hasKey: false, id: null };
    const base = !liveSignedIn()
      ? 'Sign in to use live bot.'
      : (info.hasKey ? 'Stored Kalshi key ready' + (info.id ? ' · ' + String(info.id).slice(0,8) + '...' : '') + '.' : 'No stored Kalshi key found in this browser.');
    keyStatusEl.textContent = msg || base;
    keyStatusEl.className = 'key-status ' + (cls || (info.hasKey && liveSignedIn() ? 'ok' : 'warn'));
  }

  function updateTradeStatus() {
    const lim = liveLimits();
    const engine = typeof getLiveLimits === 'function' ? getLiveLimits() : { daySpent: 0 };
    const info = typeof getTradingKeyInfo === 'function' ? getTradingKeyInfo() : { hasKey: false };
    const signed = liveSignedIn();
    const rule = activeRuleName();
    const armed = typeof isLiveArmed === 'function' ? isLiveArmed() : false;
    let text;
    let cls = 'trade-status ';
    if (!signed) { text = 'Live off · sign in required · ' + rule + ' selected'; cls += 'trade-paper'; }
    else if (!info.hasKey) { text = 'Live off · no stored key · ' + rule + ' selected'; cls += 'trade-paper'; }
    else if (!armed) { text = 'Live off · ' + rule + ' active · spent $' + Number(engine.daySpent||0).toFixed(2) + '/$' + lim.day.toFixed(2); cls += 'trade-paper'; }
    else { text = `LIVE ARMED · ${rule} active · spent $${Number(engine.daySpent||0).toFixed(2)}/$${lim.day.toFixed(2)} · bid max $${lim.bid.toFixed(2)}`; cls += 'trade-live'; }
    if (tradeStatus) { tradeStatus.textContent = text; tradeStatus.className = cls; }
    if (armLiveBtn) armLiveBtn.textContent = armed ? 'Armed (live)' : 'Arm live bot';
    renderKeyStatus();
  }

  function disarmLiveUi(reason) {
    /*liveArmed state in engine*/
    updateTradeStatus();
    if (reason && keyStatusEl) {
      keyStatusEl.textContent = reason;
      keyStatusEl.className = 'key-status warn';
    }
  }

  function resetLiveLimitsUi() {
    if (!liveSignedIn()) { alert('Sign in to reset limits.'); return; }
    const bid = prompt('Max $ per bid (per trade):', String(liveLimits().bid));
    if (bid == null) return;
    const day = prompt('Max $ to bid for the day:', String(liveLimits().day));
    if (day == null) return;
    const bidN = Math.max(1, num(bid, 5));
    const dayN = Math.max(1, num(day, 25));
    if (tradeBidMaxInput) tradeBidMaxInput.value = String(bidN);
    if (tradeDayMaxInput) tradeDayMaxInput.value = String(dayN);
    saveLiveLimits();
    resetLiveLimitsEngine(bidN, dayN);
    disarmLiveUi('Limits reset. Review the inputs, then arm live bot when ready.');
  }

  async function armLiveBot() {
    if (isLiveArmed()) { disarmLiveEngine(); disarmLiveUi('Live bot disarmed.'); return; }
    if (!liveSignedIn()) { alert('Sign in to use the live bot.'); updateTradeStatus(); return; }
    let info = typeof getTradingKeyInfo === 'function' ? getTradingKeyInfo() : { hasKey: false };
    if (!info.hasKey && typeof loadTradingKey === 'function') {
      try { await loadTradingKey(); } catch (_) {}
      info = getTradingKeyInfo();
    }
    if (!info.hasKey) {
      alert('No stored Kalshi key found in this browser. Live key entry was removed from this page; use a browser that already has the key stored.');
      renderKeyStatus('No stored Kalshi key found in this browser.', 'bad');
      return;
    }
    saveLiveLimits();
    const lim = liveLimits();
    setLiveLimits(lim.bid, lim.day);
    const engine = getLiveLimits();
    if (Number(engine.daySpent || 0) >= lim.day) {
      alert('Daily max already reached. Use Reset limit to set a new day max.');
      return;
    }
    const ok = prompt(`REAL MONEY. Arm live bot?\nRule: ${activeRuleName()}\nMax per bid: $${lim.bid.toFixed(2)}\nMax per day: $${lim.day.toFixed(2)}\nSpent today: $${Number(engine.daySpent||0).toFixed(2)}\n\nType ARM to continue.`);
    if (ok !== 'ARM') return;
    armLive();
    updateTradeStatus();
    renderKeyStatus(`LIVE ARMED · following ${activeRuleName()} · emergency shut off stops new entries.`, 'warn');
  }

  if (armLiveBtn) armLiveBtn.addEventListener('click', armLiveBot);
  if (emergencyStopBtn) emergencyStopBtn.addEventListener('click', () => { disarmLiveEngine(); disarmLiveUi('Emergency shut off: live bot disarmed. No new entries.'); });
  if (resetLimitBtn) resetLimitBtn.addEventListener('click', resetLiveLimitsUi);
  if (tradeBidMaxInput) tradeBidMaxInput.addEventListener('change', () => { saveLiveLimits(); updateTradeStatus(); });
  if (tradeDayMaxInput) tradeDayMaxInput.addEventListener('change', () => { saveLiveLimits(); updateTradeStatus(); });

  // Keep old names harmless if referenced elsewhere
  const liveModeInput = { checked: false, addEventListener(){} };
  const paperModeInput = { checked: true, addEventListener(){} };

  async function placeOrder() {
    if (!liveSignedIn()) { alert('Sign in to use live bot.'); return; }
    if (!isLiveArmed()) { alert('Arm live bot first.'); return; }
    if (!currentTicker || !orderbook) { alert('No market loaded yet.'); return; }
    const info = getTradingKeyInfo();
    if (!info.hasKey) { alert('No stored Kalshi key found in this browser.'); return; }
    saveLiveLimits();
    const lim = liveLimits(); setLiveLimits(lim.bid, lim.day);
    const engine = getLiveLimits();
    const remaining = Math.max(0, lim.day - Number(engine.daySpent || 0));
    const amount = Math.min(parseFloat(tradeAmountInput.value), lim.bid, remaining);
    if (!isFinite(amount) || amount <= 0) { alert('Enter a valid amount within bid/day limits.'); return; }
    const yesPct = orderbook.yesPct();
    if (yesPct == null) { alert('No Kalshi price available.'); return; }
    const side = yesPct < 50 ? 'yes' : 'no';
    const pricePerContract = side === 'yes' ? yesPct : (100 - yesPct);
    const count = Math.floor(amount * 100 / pricePerContract);
    if (count <= 0) { alert('Amount too small for 1 contract at this price.'); return; }
    const resp = prompt(`PLACE LIVE ORDER (${activeRuleName()}):\n${side.toUpperCase()} ${count} contracts @ ~${pricePerContract.toFixed(1)}c\nAmount: $${amount.toFixed(2)} (bid max $${lim.bid.toFixed(2)}, day left $${remaining.toFixed(2)})\nMarket: ${currentTicker}\n\nType CONFIRM to proceed.`);
    if (resp !== 'CONFIRM') { if (tradeStatus) tradeStatus.textContent = 'Live order cancelled.'; return; }
    try {
      if (tradeStatus) tradeStatus.textContent = 'Placing order...';
      const res = await placeKalshiOrder(currentTicker, side, count, Math.ceil(pricePerContract));
      liveDay.spent = +(liveDay.spent + amount).toFixed(2);
      saveLiveDay();
      if (tradeStatus) tradeStatus.textContent = `Order placed: ${side.toUpperCase()} ${count} @ ${pricePerContract.toFixed(1)}c (${res.status || 'ok'})`;
      updateTradeStatus();
    } catch (e) {
      if (tradeStatus) tradeStatus.textContent = `Order failed: ${e.message}`;
      alert(`Order failed: ${e.message}`);
    }
  }

  if (placeOrderBtn) placeOrderBtn.addEventListener('click', placeOrder);
  // ========== Tabs ==========
  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      tabBtns.forEach(b => b.classList.toggle('active', b === btn));
      tabPanels.forEach(p => p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`));
      if (chart) {
        chart.applyOptions({ width: chartContainer.clientWidth, height: chartContainer.clientHeight });
      }
    });
  });

  // ========== Theme ==========
  const themeBtn = document.getElementById('theme-btn');
  themeBtn.addEventListener('click', () => {
    isDark = !isDark;
    document.documentElement.style.setProperty('--bg', isDark ? '#0b0e11' : '#ffffff');
    document.documentElement.style.setProperty('--bg-secondary', isDark ? '#12161c' : '#f5f5f5');
    document.documentElement.style.setProperty('--border', isDark ? '#1e2329' : '#e0e3eb');
    document.documentElement.style.setProperty('--text', isDark ? '#eaecef' : '#1e2329');
    document.documentElement.style.setProperty('--text-secondary', isDark ? '#848e9c' : '#707a8a');
    document.documentElement.style.setProperty('--hover', isDark ? '#1e2329' : '#eaecef');
    createChart();
    applySeriesData();
    applyZoom(currentZoom);
    renderOrderbook(orderbook);
  });

  // ========== Orderbook refresh buttons ==========
  document.getElementById('ob-refresh').addEventListener('click', poll);
  const obAutoBtn = document.getElementById('ob-auto');
  obAutoBtn.addEventListener('click', (e) => {
    const btn = e.target;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
      btn.classList.remove('active');
      btn.textContent = 'Auto 5s';
    } else {
      btn.classList.add('active');
      btn.textContent = 'Auto On';
      startPolling();
    }
  });

  function startPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    const loop = async () => {
      // Don't spend requests or function invocations on a hidden tab
      if (document.visibilityState === 'visible') await poll();
      pollTimer = setTimeout(loop, POLL_MS);
    };
    loop();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      poll();
      loadRemoteModel();
    } else {
      saveHist(true);
      syncJournal(true, true);
    }
  });
  window.addEventListener('pagehide', () => {
    saveHist(true);
    syncJournal(true, true);
  });

  // ========== Chart zoom (single button + dropdown) ==========
  const zoomBtn = document.getElementById('zoom-btn');
  const zoomDropdown = document.getElementById('zoom-dropdown');
  let currentZoom = 'fit';

  zoomBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    zoomDropdown.classList.toggle('hidden');
  });

  zoomDropdown.addEventListener('click', (e) => {
    const item = e.target.closest('.dropdown-item');
    if (!item) return;
    e.stopPropagation();
    applyZoom(item.dataset.zoom);
    zoomDropdown.classList.add('hidden');
  });

  // ========== Chart mode (line / candlesticks) ==========
  const modeBtn = document.getElementById('mode-btn');
  if (modeBtn) {
    modeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setChartMode(chartMode === 'candles' ? 'line' : 'candles');
    });
  }
  const candle5sBtn = document.getElementById('candle-5s-btn');
  if (candle5sBtn) {
    candle5sBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setCandle5sEnabled(!candle5sEnabled);
    });
  }

  function applyZoom(range) {
    if (!chart) return;
    currentZoom = range;
    const ts = chart.timeScale();
    if (range === 'fit') {
      currentZoom = 'fit';
      if (chartMode === 'candles') { applySessionRange(true); return; }
      ts.fitContent();
      renderPrediction(orderbook);
      renderPairAlert(orderbook);
      return;
    }
    const seconds = parseInt(range, 10);
    if (!isFinite(seconds)) { ts.fitContent(); renderPrediction(orderbook); renderPairAlert(orderbook); return; }
    const now = Math.floor(Date.now() / 1000);
    try {
      ts.setVisibleRange({ from: now - seconds, to: now + 5 });
    } catch (_) {
      ts.fitContent();
    }
    renderPrediction(orderbook);
    renderPairAlert(orderbook);
  }

  // ========== Symbol switch ==========
  symbolDropdown.addEventListener('click', (e) => {
    const item = e.target.closest('.dropdown-item');
    if (!item) return;
    saveHist(true);
    currentSeries = item.dataset.series;
    currentSymbolEl.textContent = currentSeries.slice(2, 5) + ' 15m';
    syncTickerSelect();
    yesPrices = [];
    noPrices = [];
    binancePrices = [];
    yesCandles = [];
      yesCandles1mBackup = null;
    targetPrices = [];
    predModel.pending = [];
    pairState = 'none';
    restoreHist();
    const cfg = SERIES_MAP[currentSeries];
    if (cfg) startRefFeeds(cfg.product);
    if (chart) applySeriesData();
    symbolDropdown.classList.add('hidden');
    loadMarketWindow();
    loadRemoteModel();
    tacticsCandles = [];
    setTimeout(backfillTactics, 1200);
  });

  document.addEventListener('click', () => {
    symbolDropdown.classList.add('hidden');
    zoomDropdown.classList.add('hidden');
  });

  // ========== Tactics / pattern library (v72) ==========
  // One snapshot per 15m window across the last ~5 hours. Upright and
  // upside-down shapes are kept as separate cards but share one family total.
  const tacticsLauncher = document.getElementById('tactics-launcher');
  const tacticsPanel = document.getElementById('tactics-panel');
  const tacticsGrid = document.getElementById('tactics-grid');
  const tacticsCount = document.getElementById('tactics-count');
  const tacticsNote = document.getElementById('tactics-note');
  let tacticsCandles = [];

  function refreshTactics() {
    try {
      const bias = Tactics.ingest(currentSeries, tacticsCandles, null, firstWindowEarlyInfo());
      Tactics.render(currentSeries, tacticsGrid);
      const st = Tactics.getStats(currentSeries);
      if (tacticsCount) tacticsCount.textContent = String(st.shapes || 0);
      const sub = document.getElementById('tactics-sub');
      if (sub) sub.textContent = `Last 5 hours - ${st.snapshots || 0} snapshots - ${st.shapes || 0} named shapes. Upside-down shapes are kept too and counted in the same family.`;

      const earlyEl = document.getElementById('tactics-early');
      const eb = Tactics.currentEarly();
      if (earlyEl) {
        if (eb && eb.source === 'early3') {
          const word = eb.lean === 1 ? 'UP' : eb.lean === -1 ? 'DOWN' : 'FLAT';
          earlyEl.textContent = `Early compare: first-3m image ${eb.earlySig} matched ${eb.samples} past windows → next ${word} ${Math.round((eb.confidence || 0) * 100)}% (${eb.name}). Bots use this bias.`;
          earlyEl.className = 'tactics-early ' + (eb.lean === 1 ? 'up' : eb.lean === -1 ? 'down' : 'flat');
        } else {
          earlyEl.textContent = 'Early compare: waiting for the first 3 minutes of the live window and matching history.';
          earlyEl.className = 'tactics-early muted';
        }
      }
      return bias;
    } catch (e) {
      console.error('tactics refresh error', e);
      return null;
    }
  }

  async function backfillTactics() {
    try {
      const endMs = Date.now();
      const startMs = endMs - 5 * 3600 * 1000;
      const markets = [];
      try {
        const data = await kalshiGet(`/markets?series_ticker=${encodeURIComponent(currentSeries)}&status=settled&min_close_ts=${Math.floor(startMs / 1000)}&max_close_ts=${Math.floor(endMs / 1000)}&limit=100`);
        for (const m of (data.markets || [])) {
          const closeMs = Date.parse(m.close_time);
          if (isFinite(closeMs) && m.ticker) markets.push({ ticker: m.ticker, closeMs });
        }
      } catch (_) {}
      if (currentTicker) markets.push({ ticker: currentTicker, closeMs: endMs });

      // Kalshi only returns recent candles per market, so fetch one market at
      // a time and merge. Four at a time keeps the edge relay comfortable.
      const merged = new Map((tacticsCandles || []).map(c => [c.time, c]));
      for (let i = 0; i < markets.length; i += 4) {
        const batch = markets.slice(i, i + 4);
        await Promise.all(batch.map(async (m) => {
          try {
            const cs = await fetchCandlesticks(currentSeries, m.ticker, m.closeMs - 15 * 60 * 1000, m.closeMs);
            for (const c of cs) merged.set(c.time, c);
          } catch (_) {}
        }));
      }
      tacticsCandles = [...merged.values()].sort((a, b) => a.time - b.time);
      if (tacticsCandles.length) {
        const byTime = new Map(yesCandles.map(c => [c.time, c]));
        for (const c of tacticsCandles) byTime.set(c.time, c);
        yesCandles = [...byTime.values()].sort((a, b) => a.time - b.time).slice(-CANDLE_MAX);
        if (!candle5sEnabled) applySeriesData();
      }
    } catch (e) {
      console.error('tactics backfill error', e);
    }
    refreshTactics();
  }

  function showTacticsNote(text, bad) {
    if (!tacticsNote) return;
    tacticsNote.textContent = text;
    tacticsNote.classList.toggle('bad', !!bad);
    tacticsNote.classList.remove('hidden');
    clearTimeout(showTacticsNote._t);
    showTacticsNote._t = setTimeout(() => tacticsNote.classList.add('hidden'), 4500);
  }

  if (tacticsLauncher) {
    tacticsLauncher.addEventListener('click', (e) => {
      e.stopPropagation();
      tacticsPanel.classList.toggle('hidden');
      refreshTactics();
    });
  }
  const tacticsClose = document.getElementById('tactics-close');
  if (tacticsClose) tacticsClose.addEventListener('click', (e) => {
    e.stopPropagation();
    tacticsPanel.classList.add('hidden');
  });
  const tacticAdd = document.getElementById('tactic-add');
  if (tacticAdd) tacticAdd.addEventListener('click', (e) => {
    e.stopPropagation();
    const name = (document.getElementById('tactic-name') || {}).value || '';
    const sig = (document.getElementById('tactic-sig') || {}).value || '';
    const arrow = (document.getElementById('tactic-arrow') || {}).value || 'up';
    const res = Tactics.addCustom(currentSeries, name, sig, arrow);
    if (!res.ok) showTacticsNote(res.error || 'Invalid shape', true);
    else {
      showTacticsNote('Added "' + String(name).trim() + '" to your tactics library.');
      (document.getElementById('tactic-name') || {}).value = '';
      (document.getElementById('tactic-sig') || {}).value = '';
      refreshTactics();
    }
  });
  if (tacticsPanel) tacticsPanel.addEventListener('click', (e) => e.stopPropagation());

  // ========== Init ==========
  onHoldDone(() => syncJournal());
  replayHistory();
  backfillDaily();
  backfillWindows();
  restoreHist();
  createChart();
  updateModeButton();
  applySeriesData();
  const cfg = SERIES_MAP[currentSeries];
  if (cfg) startRefFeeds(cfg.product);
  loadMarketWindow();
  startPolling();
  renderScalpList();
  renderPredStats();
  renderPredLog();
  refreshTactics();
  setTimeout(backfillTactics, 1200);
  setInterval(refreshTactics, 15000);
  setInterval(backfillTactics, 5 * 60 * 1000);
  renderSyncStatus();
  loadRemoteModel();
  setTimeout(() => syncJournal(true), 5000);
  updateTradeStatus();
  setInterval(updateTradeStatus, 1500);
  window.__updateTradeStatus = updateTradeStatus;
  try {
    authApi.onAccess(() => {
      if (!liveSignedIn()) { try { disarmLiveEngine(); } catch (_) {} }
      try { updateTradeStatus(); } catch (_) {}
    });
  } catch (_) {}
  initAuth().catch((e) => console.error('Auth init failed', e));
  loadTradingKey()
    .then(() => { renderKeyStatus(); updateTradeStatus(); })
      .catch((e) => { console.error('Key restore failed', e); renderKeyStatus('Saved key could not be restored - upload it again.', 'bad'); });

})();


















