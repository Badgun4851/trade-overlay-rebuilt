/**
 * Kalshi public market data client.
 * Reads orderbooks and market info from Kalshi's public API — no auth key needed
 * for market data reads.
 *
 * Order placement goes through your LOCAL trade proxy (kalshi-trade-proxy.js)
 * so your RSA private key never touches the browser.
 */

// Kalshi rejects browser requests (CORS), so all reads go through the
// Netlify Function relay defined in netlify/functions/kalshi.js
const KALSHI_BASES = ['/api/kalshi'];

let goodBase = KALSHI_BASES[0];

// Set this to your local proxy URL if running live trading
// e.g. 'http://localhost:3333'
let TRADE_PROXY_URL = '';

export function setTradeProxy(url) {
  TRADE_PROXY_URL = url.replace(/\/$/, '');
}

async function kalshiGet(path) {
  const errs = [];
  const bases = [goodBase, ...KALSHI_BASES.filter(b => b !== goodBase)];
  for (const base of bases) {
    try {
      const res = await fetch(base + path, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      goodBase = base;
      return data;
    } catch (e) {
      errs.push(base.replace('https://', '').split('/')[0] + ': ' + (e.message || 'failed'));
    }
  }
  throw new Error(errs.join(' | '));
}

function num(v) {
  const n = parseFloat(v);
  return isFinite(n) ? n : null;
}

export class KalshiOrderbook {
  constructor(ticker) {
    this.ticker = ticker;
    this.yesBids = [];
    this.noBids = [];
    this.bestYesBid = null;
    this.bestYesAsk = null;
    this.mid = null;
    this.spread = null;
    this.timestamp = null;
  }

  updateFromAPI(data) {
    // Kalshi now returns `orderbook_fp` with dollar-string pairs
    // (e.g. yes_dollars: [["0.4700", "100"]]); older payloads used
    // `yes`/`no` with cent prices. Support both.
    const root = (data && data.orderbook_fp) ? data.orderbook_fp : (data || {});
    const legacy = Array.isArray(root.yes) || Array.isArray(root.no);

    const readSide = (arr, scale) => (arr || [])
      .map(e => Array.isArray(e)
        ? { price: num(e[0]) != null ? num(e[0]) * scale : null, size: num(e[1]) }
        : { price: num(e.price) != null ? num(e.price) * scale : null, size: num(e.size) })
      .filter(e => e.price != null && e.size != null);

    const yes = readSide(legacy ? root.yes : root.yes_dollars, legacy ? 1 : 100);
    const no = readSide(legacy ? root.no : root.no_dollars, legacy ? 1 : 100);

    yes.sort((a, b) => b.price - a.price);
    no.sort((a, b) => b.price - a.price);

    this.yesBids = yes;
    this.noBids = no;

    this.bestYesBid = yes[0] ? yes[0].price : null;
    const bestNoBid = no[0] ? no[0].price : null;
    this.bestYesAsk = bestNoBid != null ? 100 - bestNoBid : null;

    if (this.bestYesBid != null && this.bestYesAsk != null) {
      this.mid = (this.bestYesBid + this.bestYesAsk) / 2;
      this.spread = this.bestYesAsk - this.bestYesBid;
    } else {
      this.mid = null;
      this.spread = null;
    }

    this.timestamp = Date.now();
    return this;
  }

  yesPct() { return this.mid != null ? this.mid : null; }
  noPct() { return this.mid != null ? 100 - this.mid : null; }
}

export async function fetchOrderbook(ticker) {
  const ob = new KalshiOrderbook(ticker);
  const data = await kalshiGet(`/markets/${encodeURIComponent(ticker)}/orderbook`);
  ob.updateFromAPI(data);
  return ob;
}

export async function fetchOpenMarkets(seriesTicker = 'KXBTC15M', limit = 20) {
  const data = await kalshiGet(`/markets?status=open&series_ticker=${encodeURIComponent(seriesTicker)}&limit=${limit}`);
  const now = Date.now();
  const wins = (data.markets || [])
    .map(m => parseMarket(m))
    .filter(w => w && w.closeMs > now)
    .sort((a, b) => a.closeMs - b.closeMs);
  return wins;
}

function parseMarket(m) {
  if (!m || typeof m !== 'object') return null;
  const closeMs = Date.parse(m.close_time);
  if (!isFinite(closeMs)) return null;

  let target = null;
  for (const v of [m.floor_strike, m.cap_strike, m.strike_price]) {
    const n = num(v);
    if (n !== null && n > 100) { target = n; break; }
  }

  return {
    ticker: m.ticker,
    title: m.title || m.subtitle || m.ticker,
    closeMs,
    startMs: closeMs - 15 * 60 * 1000,
    target,
    status: m.status,
  };
}

export async function fetchMarketDetails(ticker) {
  const data = await kalshiGet(`/markets/${encodeURIComponent(ticker)}`);
  return data.market || data;
}

/**
 * Place a limit order via your LOCAL trade proxy.
 * The proxy signs with your RSA key and forwards to Kalshi.
 *
 * @param {Object} params
 * @param {string} params.ticker - Kalshi market ticker
 * @param {string} params.side - 'yes' or 'no'
 * @param {number} params.count - number of contracts
 * @param {number} params.maxPriceCents - limit price in cents (1-99)
 * @returns {Promise<Object>}
 */
export async function placeOrderViaProxy({ ticker, side, count, maxPriceCents }) {
  if (!TRADE_PROXY_URL) {
    throw new Error('Trade proxy URL not set. Set TRADE_PROXY_URL to your local proxy.');
  }

  const body = {
    ticker,
    action: 'buy',
    side,
    type: 'limit',
    count: Math.floor(count),
    max_price: Math.floor(maxPriceCents),
    exponent: -2,
  };

  const res = await fetch(`${TRADE_PROXY_URL}/trade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Proxy HTTP ${res.status}: ${errText}`);
  }

  return res.json();
}

export { kalshiGet };
