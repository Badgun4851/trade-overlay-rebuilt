import { fetchOpenMarkets, fetchOrderbook, placeOrderViaProxy, setTradeProxy } from './kalshi.js?v=4';
import { scalpEngine } from './scalper.js?v=5';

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
  const pairGapEl = document.getElementById('pair-gap');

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

  // Trading panel DOM (scalp tab)
  const proxyUrlInput = document.getElementById('proxy-url');
  const liveModeInput = document.getElementById('live-mode');
  const paperModeInput = document.getElementById('paper-mode');
  const tradeAmountInput = document.getElementById('trade-amount');
  const placeOrderBtn = document.getElementById('place-order-btn');
  const tradeStatus = document.getElementById('trade-status');

  // ========== State ==========
  let currentSeries = 'KXBTC15M';
  let currentTicker = null;
  let windowInfo = null;
  let orderbook = null;
  let binancePrice = null;
  let chart = null;
  let yesLine = null;
  let noLine = null;
  let binanceLine = null;
  let targetLine = null;
  let yesPrices = [];
  let noPrices = [];
  let binancePrices = [];
  let targetPrices = [];
  let pollTimer = null;
  let isDark = true;
  let lastRolloverAt = 0;
  let predUp = null;   // smoothed probability of an upward move (0..1)
  let predSide = 0;    // +1 showing "spike", -1 showing "drop" (hysteresis)
  let lastMissUntil = 0;
  let pairState = 'none'; // none | watch | collide | split

  // ========== Prediction journal + self-correction ==========
  // Every call is snapshot at most every 5s and scored against the reference
  // price 30s later. Misses feed a per-series bias (online calibration) and are
  // kept in localStorage so the odds keep improving and the history survives
  // reloads.
  const PRED_KEY = 'kalshi_pred_journal_v1';
  const PRED_HORIZON_MS = 30000;
  const PRED_LOG_MAX = 120;
  const PRED_MOVE_EPS = 0.00005; // ignore moves under 0.005%

  let predModel = loadPredModel();

  function loadPredModel() {
    try {
      const m = JSON.parse(localStorage.getItem(PRED_KEY) || 'null');
      if (m && typeof m === 'object') {
        return {
          bias: (m.bias && typeof m.bias === 'object') ? m.bias : {},
          pending: Array.isArray(m.pending) ? m.pending : [],
          log: Array.isArray(m.log) ? m.log : [],
        };
      }
    } catch (_) {}
    return { bias: {}, pending: [], log: [] };
  }

  function savePredModel() {
    try { localStorage.setItem(PRED_KEY, JSON.stringify(predModel)); } catch (_) {}
  }

  function predBias(series) {
    const b = Number(predModel.bias[series]);
    return isFinite(b) ? Math.max(-1.2, Math.min(1.2, b)) : 0;
  }

  function calibrate(p, bias) {
    const logit = Math.log(p / (1 - p)) + bias;
    return 1 / (1 + Math.exp(-logit));
  }

  function recordOutcome(series, pUp, hit, movePct, manual) {
    const dir = pUp >= 0.5 ? 'spike' : 'drop';
    const pct = Math.round((pUp >= 0.5 ? pUp : 1 - pUp) * 100);
    predModel.log.unshift({
      t: Date.now(),
      series,
      pct,
      dir,
      hit,
      movePct: movePct == null ? null : +movePct.toFixed(4),
      manual: !!manual,
    });
    predModel.log = predModel.log.slice(0, PRED_LOG_MAX);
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
      let b = predBias(s.series);
      b += 0.12 * (y - s.pUp); // logistic gradient step
      predModel.bias[s.series] = Math.max(-1.2, Math.min(1.2, b));
      recordOutcome(s.series, s.pUp, hit, move * 100, false);
    }
    savePredModel();
    renderPredStats();
    renderPredLog();
  }

  // Manual correction: "that call was wrong" — stronger gradient step.
  function logManualMiss() {
    if (predUp == null) return;
    const series = currentSeries;
    const last = predModel.pending.pop(); // newest snapshot if available
    const pUp = last ? last.pUp : predUp;
    let b = predBias(series);
    b += 0.3 * ((pUp >= 0.5 ? 0 : 1) - pUp);
    predModel.bias[series] = Math.max(-1.2, Math.min(1.2, b));

    recordOutcome(series, pUp, false, null, true);
    savePredModel();
    renderPredStats();
    renderPredLog();
    if (predStatsEl) {
      predStatsEl.dataset.flash = '1';
      setTimeout(() => { if (predStatsEl) delete predStatsEl.dataset.flash; }, 2500);
    }
  }

  function renderPredStats() {
    if (!predStatsEl) return;
    const scored = predModel.log.filter(r => r.hit != null).slice(0, 20);
    if (!scored.length) {
      predStatsEl.textContent = 'Pred: —';
      predStatsEl.className = 'win-pred-score';
      return;
    }
    const hits = scored.filter(r => r.hit).length;
    const pct = Math.round((hits / scored.length) * 100);
    predStatsEl.textContent = `Pred: ${pct}% · ${hits}/${scored.length}`;
    predStatsEl.className = 'win-pred-score ' + (pct >= 60 ? 'good' : pct < 45 ? 'bad' : 'mid');
    predStatsEl.title = 'Directional hit rate over the last 20 scored calls. Misses retrain the odds; click ↺ wrong to correct one manually.';
  }

  function renderPredLog() {
    if (!predLogEl) return;
    const rows = predModel.log.slice(0, 12);
    if (!rows.length) {
      predLogEl.innerHTML = '<div class="pred-empty">No calls scored yet — each prediction is checked 30s later.</div>';
      return;
    }
    predLogEl.innerHTML = rows.map(r => {
      const time = new Date(r.t).toLocaleTimeString();
      const result = r.hit === true ? '✓ hit' : r.hit === false ? '✗ miss' : '—';
      const move = r.movePct != null
        ? (r.movePct > 0 ? '+' : '') + r.movePct.toFixed(3) + '%'
        : (r.manual ? 'manual' : '—');
      return `
        <div class="pred-row ${r.hit === true ? 'hit' : r.hit === false ? 'miss' : ''}${r.manual ? ' manual' : ''}">
          <span class="pred-time">${time}</span>
          <span class="pred-call">💡 ${r.pct}% ${r.dir}</span>
          <span class="pred-move">${move}</span>
          <span class="pred-res">${result}</span>
        </div>
      `;
    }).join('');
  }

  // Trading state
  let tradeProxyUrl = '';
  let liveTrading = false;

  // ========== Chart setup ==========
  function createChart() {
    if (chart) chart.remove();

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
    });

    // NO % line (right scale, 0-100)
    noLine = chart.addLineSeries({
      color: '#f6465d',
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      priceScaleId: 'right',
    });

    // Reference price line (left scale, asset price)
    binanceLine = chart.addLineSeries({
      color: '#0ecb81',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: true,
      priceScaleId: 'left',
    });

    // Kalshi settlement target (left scale, asset price) — dashed yellow
    targetLine = chart.addLineSeries({
      color: '#f0b90b',
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: true,
      priceScaleId: 'left',
      title: 'Target',
    });

    // Dip zone bands on YES% scale (right)
    const dipBandTop = chart.addLineSeries({
      color: 'rgba(246, 70, 93, 0.35)',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      priceScaleId: 'right',
    });
    const dipBandBot = chart.addLineSeries({
      color: 'rgba(246, 70, 93, 0.35)',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      priceScaleId: 'right',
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

    chart.applyOptions({
      width: chartContainer.clientWidth,
      height: chartContainer.clientHeight,
    });

    // In-chart prediction badge (anchored to the reference-price line)
    if (!document.getElementById('pred-bulb')) {
      const pred = document.createElement('div');
      pred.id = 'pred-bulb';
      pred.className = 'pred-bulb hidden';
      pred.textContent = '💡 —';
      chartContainer.appendChild(pred);
    }

    // In-chart YES/NO convergence / divergence alert
    if (!document.getElementById('pair-alert')) {
      const pair = document.createElement('div');
      pair.id = 'pair-alert';
      pair.className = 'pair-alert hidden';
      chartContainer.appendChild(pair);
    }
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

    const ly = yesLine.priceToCoordinate(yp);
    const ny = noLine.priceToCoordinate(np);
    if (ly == null || ny == null) { el.classList.add('hidden'); return; }

    const last = yesPrices[yesPrices.length - 1];
    let x = last ? chart.timeScale().timeToCoordinate(last.time) : null;
    if (x == null) x = chartContainer.clientWidth - 80;
    x = Math.max(90, Math.min(chartContainer.clientWidth - 4, x - 8));

    el.style.left = Math.round(x) + 'px';
    el.style.top = Math.round((ly + ny) / 2) + 'px';
    el.classList.remove('hidden');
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
    const baseP = Math.max(0.05, Math.min(0.95, 0.5 + 0.45 * imbalance));
    const raw = calibrate(baseP, predBias(currentSeries));
    predUp = predUp == null ? raw : predUp + 0.3 * (raw - predUp);

    // Keep the previous direction until the smoothed odds clearly flip
    if (predSide === 0) predSide = predUp >= 0.5 ? 1 : -1;
    else if (predSide > 0 && predUp < 0.47) predSide = -1;
    else if (predSide < 0 && predUp > 0.53) predSide = 1;

    const up = predSide > 0;
    const pct = Math.round((up ? predUp : 1 - predUp) * 100);

    el.textContent = `💡 ${pct}% ${up ? 'spike' : 'drop'}`;
    el.className = 'pred-bulb ' + (up ? 'up' : 'down');

    const yesPct = ob.yesPct();
    if (yesPct != null && yesPct >= 25 && yesPct <= 30) el.classList.add('dip');
    if (Date.now() < lastMissUntil) el.classList.add('miss');
    el.title = `Order book top 5 levels: ${Math.round(bidVol)} YES bids vs ${Math.round(askVol)} YES asks — ${Math.round(imbalance * 100)}% imbalance`;

    const y = binanceLine.priceToCoordinate(binancePrice);
    if (y == null) { el.classList.add('hidden'); return; }

    const last = binancePrices[binancePrices.length - 1];
    let x = last ? chart.timeScale().timeToCoordinate(last.time) : null;
    if (x == null) x = chartContainer.clientWidth - 80;
    x = Math.max(70, Math.min(chartContainer.clientWidth - 4, x - 6));

    el.style.left = Math.round(x) + 'px';
    el.style.top = Math.round(y) + 'px';
    el.classList.remove('hidden');
  }

  // Snapshot the current call every 5s (pending outcomes are scored later).
  function predTick() {
    if (!windowInfo || binancePrice == null || predUp == null) return;
    const now = Date.now();
    const last = predModel.pending[predModel.pending.length - 1];
    if (!last || now - last.t >= 5000) {
      predModel.pending.push({ t: now, series: currentSeries, pUp: predUp, ref: binancePrice });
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
    binancePrices = [];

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
  async function loadMarketWindow() {
    try {
      const wins = await fetchOpenMarkets(currentSeries, 20);
      if (wins.length === 0) {
        // Kalshi briefly has no open market between windows; retry instead of stalling
        setStatus(false, 'Waiting for market');
        setTimeout(loadMarketWindow, 5000);
        return;
      }
      const w = wins[0];
      currentTicker = w.ticker;
      windowInfo = w;
      predUp = null;
      predSide = 0;
      currentSymbolEl.textContent = w.ticker;

      renderTargetLine();

      // Dip bands on YES% scale (25 and 30)
      if (chart) {
        const startSec = Math.floor(windowInfo.startMs / 1000);
        const closeSec = Math.floor(windowInfo.closeMs / 1000);
        chart.__dipTop.setData([{ time: startSec, value: 30 }, { time: closeSec, value: 30 }]);
        chart.__dipBot.setData([{ time: startSec, value: 25 }, { time: closeSec, value: 25 }]);

        // Dashed yellow target line at the settlement reference price
        if (windowInfo.target != null) {
          targetPrices = [
            { time: startSec, value: windowInfo.target },
            { time: closeSec, value: windowInfo.target },
          ];
          targetLine.setData(targetPrices);
        } else {
          targetPrices = [];
          targetLine.setData([]);
        }
      }

      await poll();
    } catch (e) {
      console.error('loadMarketWindow error', e);
      setStatus(false, e.message || 'Market load failed');
    }
  }

  async function poll() {
    if (!currentTicker) return;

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
        yesLine.setData(yesPrices);
      }
      if (noPct != null) {
        if (noPrices.length && noPrices[noPrices.length - 1].time === nowSec) {
          noPrices[noPrices.length - 1].value = noPct;
        } else {
          noPrices.push({ time: nowSec, value: noPct });
          if (noPrices.length > MAX_POINTS) noPrices.shift();
        }
        noLine.setData(noPrices);
      }

      // Window timer
      if (windowInfo) {
        const remaining = Math.max(0, windowInfo.closeMs - Date.now());
        const mins = Math.floor(remaining / 60000);
        const secs = Math.floor((remaining % 60000) / 1000);
        windowTimerEl.textContent = `Window: ${mins}m ${secs}s left`;

        const inWindow = yesPrices.filter(p => p.time * 1000 >= windowInfo.startMs);
        const low = inWindow.length ? Math.min(...inWindow.map(p => p.value)).toFixed(1) : '—';
        windowDipEl.textContent = `Dip: ${low}%`;
      }

      renderOrderbook(ob);
      renderPrediction(ob);
      renderPairAlert(ob);
      predTick();

      if (windowInfo) {
        const signal = scalpEngine.tick(ob, windowInfo);
        if (signal) {
          showScalpBanner(signal);
          renderScalpList();
        }
      }

      const changed = scalpEngine.updateSignals(yesPct);
      if (changed.length) renderScalpList();

      lastUpdateEl.textContent = new Date().toLocaleTimeString();
      setStatus(true, 'Live');
    } catch (e) {
      console.error('poll error', e);
      setStatus(false, 'Poll error');
    }
  }

  function setStatus(online, label) {
    connectionStatus.textContent = (online ? '● ' : '● ') + (label || (online ? 'Live' : 'Offline'));
    connectionStatus.className = 'status ' + (online ? 'online' : 'offline');
  }

  // ========== Orderbook render ==========
  function renderOrderbook(ob) {
    obYesBids.innerHTML = '';
    (ob.yesBids || []).slice(0, 8).forEach(l => {
      obYesBids.insertAdjacentHTML('beforeend', `
        <div class="ob-row bid">
          <span class="price">${l.price.toFixed(1)}¢</span>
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
          <span class="price">${yesAsk.toFixed(1)}¢</span>
          <span class="size">${l.size}</span>
          <div class="ob-bar ask" style="width:${Math.min(100, (l.size / Math.max(1, ob.noBids[0]?.size || 1)) * 100)}%"></div>
        </div>
      `);
    });

    obBestYesBid.textContent = ob.bestYesBid != null ? ob.bestYesBid.toFixed(1) + '¢' : '—';
    obBestYesAsk.textContent = ob.bestYesAsk != null ? ob.bestYesAsk.toFixed(1) + '¢' : '—';
    obMid.textContent = ob.mid != null ? ob.mid.toFixed(2) + '¢' : '—';
    obSpread.textContent = ob.spread != null ? ob.spread.toFixed(2) + '¢' : '—';
  }

  // ========== Scalp signals ==========
  function showScalpBanner(signal) {
    scalpBanner.classList.remove('hidden');
    scalpTitle.textContent = signal.type + ' Signal';
    scalpDetail.textContent = `YES hit ${signal.entryPct}% at ${signal.minutesIntoWindow}min into window — double dip zone`;
  }

  scalpDismiss.addEventListener('click', () => {
    scalpBanner.classList.add('hidden');
  });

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
      const pnl = s.pnlCents != null ? (s.pnlCents > 0 ? '+' : '') + s.pnlCents + '¢' : '—';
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

  // ========== Trading panel ==========
  proxyUrlInput.addEventListener('change', (e) => {
    tradeProxyUrl = e.target.value.trim();
    setTradeProxy(tradeProxyUrl);
    updateTradeStatus();
  });

  liveModeInput.addEventListener('change', (e) => {
    liveTrading = e.target.checked;
    if (liveTrading) paperModeInput.checked = false;
    updateTradeStatus();
  });

  paperModeInput.addEventListener('change', (e) => {
    if (e.target.checked) liveTrading = false;
    liveModeInput.checked = false;
    updateTradeStatus();
  });

  function updateTradeStatus() {
    const mode = liveTrading ? 'LIVE' : tradeProxyUrl ? 'PAPER (proxy set)' : 'PAPER (no proxy)';
    tradeStatus.textContent = `Mode: ${mode} | ${tradeProxyUrl ? 'Proxy: ' + tradeProxyUrl : 'No proxy'}`;
    tradeStatus.className = liveTrading ? 'trade-live' : 'trade-paper';
  }

  async function placeOrder() {
    if (!currentTicker || !orderbook) {
      alert('No market loaded yet.');
      return;
    }

    const amount = parseFloat(tradeAmountInput.value);
    if (!isFinite(amount) || amount <= 0) {
      alert('Enter a valid trade amount.');
      return;
    }

    const yesPct = orderbook.yesPct();
    if (yesPct == null) {
      alert('No Kalshi price available.');
      return;
    }

    // Determine side: buy YES if undervalued, buy NO if overvalued
    const side = yesPct < 50 ? 'yes' : 'no';
    const maxPriceCents = side === 'yes' ? Math.round(yesPct) : Math.round(100 - yesPct);

    // Estimate contracts: amount dollars / price cents
    const pricePerContract = side === 'yes' ? yesPct : (100 - yesPct);
    const count = Math.floor(amount * 100 / pricePerContract);
    if (count <= 0) {
      alert('Amount too small for 1 contract at this price.');
      return;
    }

    const confirmMsg = liveTrading
      ? `PLACE LIVE ORDER:\n${side.toUpperCase()} ${count} contracts @ ~${pricePerContract.toFixed(1)}¢\nAmount: $${amount}\nMarket: ${currentTicker}\n\nType CONFIRM to proceed.`
      : `PAPER ORDER:\n${side.toUpperCase()} ${count} contracts @ ~${pricePerContract.toFixed(1)}¢\nAmount: $${amount}\nMarket: ${currentTicker}`;

    if (liveTrading) {
      const resp = prompt(confirmMsg);
      if (resp !== 'CONFIRM') {
        tradeStatus.textContent = 'Live order cancelled.';
        return;
      }
    } else {
      alert(confirmMsg);
    }

    if (liveTrading) {
      try {
        placeOrderBtn.disabled = true;
        placeOrderBtn.textContent = 'Placing...';
        const result = await placeOrderViaProxy({
          ticker: currentTicker,
          side,
          count,
          maxPriceCents,
        });
        tradeStatus.textContent = `LIVE ORDER PLACED: ${JSON.stringify(result)}`;
        placeOrderBtn.textContent = 'Place Live Order';
        placeOrderBtn.disabled = false;
      } catch (e) {
        console.error('Order error', e);
        tradeStatus.textContent = 'ORDER FAILED: ' + e.message;
        placeOrderBtn.textContent = 'Place Live Order';
        placeOrderBtn.disabled = false;
      }
    } else {
      tradeStatus.textContent = `Paper order logged: ${side.toUpperCase()} ${count} @ ${pricePerContract.toFixed(1)}¢`;
    }
  }

  placeOrderBtn.addEventListener('click', placeOrder);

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
    if (yesPrices.length) yesLine.setData(yesPrices);
    if (noPrices.length) noLine.setData(noPrices);
    if (binancePrices.length) binanceLine.setData(binancePrices);
    if (targetPrices.length) targetLine.setData(targetPrices);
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
    if (document.visibilityState === 'visible') poll();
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

  function applyZoom(range) {
    if (!chart) return;
    currentZoom = range;
    const ts = chart.timeScale();
    if (range === 'fit') {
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
    currentSeries = item.dataset.series;
    currentSymbolEl.textContent = item.dataset.label || currentSeries;
    yesPrices = [];
    noPrices = [];
    binancePrices = [];
    targetPrices = [];
    predModel.pending = [];
    pairState = 'none';
    const cfg = SERIES_MAP[currentSeries];
    if (cfg) startRefFeeds(cfg.product);
    symbolDropdown.classList.add('hidden');
    loadMarketWindow();
  });

  document.addEventListener('click', () => {
    symbolDropdown.classList.add('hidden');
    zoomDropdown.classList.add('hidden');
  });

  // ========== Init ==========
  createChart();
  const cfg = SERIES_MAP[currentSeries];
  if (cfg) startRefFeeds(cfg.product);
  loadMarketWindow();
  startPolling();
  renderScalpList();
  renderPredStats();
  renderPredLog();
  updateTradeStatus();

})();
