/**
 * Kalshi client.
 * Reads orderbooks and market info from Kalshi's public API â€” no auth key needed
 * for market data reads.
 *
 * Live orders sign requests in the browser with WebCrypto using the RSA private
 * key file Kalshi gives you (`<key-id>.txt`). The signed request then goes
 * through the Cloudflare edge relay (functions/api/kalshi/[[path]].js), because
 * Kalshi rejects browser-origin requests. The key never leaves your browser and
 * is never committed to the repo â€” it is kept in localStorage so you stay signed
 * in between reloads.
 */

// Kalshi rejects browser requests (CORS), so all reads go through the
// edge relay defined in functions/api/kalshi/[[path]].js
const KALSHI_BASES = ['/api/kalshi'];

// Signature path prefix the relay forwards to (no host, no /api/kalshi).
const KALSHI_SIGN_PREFIX = '/trade-api/v2';

const KEY_STORE = 'kalshi_trade_key_v1';

let goodBase = KALSHI_BASES[0];

// ========== Trading key (uploaded .txt / .pem) ==========
// { id, pem, cryptoKey, type } â€” cryptoKey is a non-extractable CryptoKey.
// type is 'rsa' (RSA-PSS) or 'ed25519' (Kalshi's current default key type).
let tradeKey = { id: '', pem: '', cryptoKey: null, type: '' };

function b64ToBytes(b64) {
  const clean = String(b64).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

// DER length encoding for the PKCS#8 wrapper below.
function derLen(n) {
  if (n < 0x80) return [n];
  const out = [];
  while (n > 0) { out.unshift(n & 0xff); n >>= 8; }
  return [0x80 | out.length, ...out];
}

// Kalshi normally hands out PKCS#8 ("BEGIN PRIVATE KEY"). If someone supplies a
// PKCS#1 ("BEGIN RSA PRIVATE KEY") file, wrap it in PKCS#8 so WebCrypto accepts it.
function pemToPkcs8(pem) {
  const body = String(pem);
  if (/BEGIN RSA PRIVATE KEY/.test(body)) {
    const pkcs1 = b64ToBytes(body);
    const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
    const octet = [0x04, ...derLen(pkcs1.length), ...pkcs1];
    const inner = [0x02, 0x01, 0x00, ...algId, ...octet];
    return new Uint8Array([0x30, ...derLen(inner.length), ...inner]);
  }
  return b64ToBytes(body);
}

// Kalshi now creates Ed25519 keys by default; older files are RSA-PSS.
// The PEM header is not a reliable type check (RSA can also be PKCS#8 with the
// generic "BEGIN PRIVATE KEY" line), so try RSA first and fall back to Ed25519.
async function importTradeKey(pem) {
  const pkcs8 = pemToPkcs8(pem);
  try {
    const key = await crypto.subtle.importKey(
      'pkcs8',
      pkcs8.buffer,
      { name: 'RSA-PSS', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    return { key, type: 'rsa' };
  } catch (_) {
    try {
      const key = await crypto.subtle.importKey(
        'pkcs8',
        pkcs8.buffer,
        { name: 'Ed25519' },
        false,
        ['sign'],
      );
      return { key, type: 'ed25519' };
    } catch (_) {
      throw new Error('Unsupported Kalshi key. Create an RSA or Ed25519 key, and use a browser with Ed25519 support (Chrome / Edge 113+).');
    }
  }
}

async function signRequest(msg) {
  if (tradeKey.type === 'ed25519') {
    return crypto.subtle.sign({ name: 'Ed25519' }, tradeKey.cryptoKey, msg);
  }
  return crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, tradeKey.cryptoKey, msg);
}

/** Restore a previously saved key (called once on startup). */
export async function loadTradingKey() {
  try {
    const raw = localStorage.getItem(KEY_STORE);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || !saved.pem) return null;
    const imported = await importTradeKey(saved.pem);
    tradeKey = { id: saved.id || '', pem: saved.pem, cryptoKey: imported.key, type: imported.type };
    return { id: tradeKey.id, type: tradeKey.type };
  } catch (_) {
    return null;
  }
}

/**
 * Store + validate an uploaded key. `id` is the Kalshi API Key ID (the UUID that
 * prefixes the .txt filename). Returns { id, keyBytes }.
 */
export async function setTradingKey(id, pem) {
  const cleanId = String(id || '').trim();
  const text = String(pem || '').trim();
  if (!/BEGIN [A-Z ]*PRIVATE KEY/.test(text)) {
    throw new Error('That file does not look like a PEM private key.');
  }
  const imported = await importTradeKey(text);
  tradeKey = { id: cleanId, pem: text, cryptoKey: imported.key, type: imported.type };
  localStorage.setItem(KEY_STORE, JSON.stringify({ id: cleanId, pem: text }));
  return { id: cleanId, type: imported.type };
}

export function clearTradingKey() {
  tradeKey = { id: '', pem: '', cryptoKey: null, type: '' };
  try { localStorage.removeItem(KEY_STORE); } catch (_) {}
}

export function getTradingKeyInfo() {
  return { id: tradeKey.id, hasKey: !!tradeKey.cryptoKey, type: tradeKey.type };
}

/** Derive the API Key ID from something like `e5ef2326-...-....txt`. */
export function keyIdFromFilename(name) {
  const m = String(name || '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m ? m[1] : '';
}

async function signedFetch(method, path, body) {
  if (!tradeKey.cryptoKey) throw new Error('Upload your Kalshi private key first.');
  if (!tradeKey.id) throw new Error('Enter your Kalshi API Key ID first.');

  // Kalshi expects the timestamp in milliseconds.
  const ts = String(Date.now());
  const msg = new TextEncoder().encode(ts + method.toUpperCase() + KALSHI_SIGN_PREFIX + path);
  const sig = await signRequest(msg);

  const headers = {
    Accept: 'application/json',
    'KALSHI-ACCESS-KEY': tradeKey.id,
    'KALSHI-ACCESS-SIGNATURE': bytesToB64(sig),
    'KALSHI-ACCESS-TIMESTAMP': ts,
  };
  if (body != null) headers['Content-Type'] = 'application/json';

  const res = await fetch(`/api/kalshi${path}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) {
    // Kalshi nests errors as { error: { code, message, details } }
    const e = (data && data.error) || data;
    const detail = e && typeof e === 'object'
      ? [e.code, e.message, e.details].filter(Boolean)
          .map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' â€” ') || JSON.stringify(e)
      : String(e || text || res.status);
    const code = e && typeof e === 'object' ? String(e.code || '') : '';
    const reason = e && typeof e === 'object' ? String(e.details || '') : '';
    let hint = '';
    if (res.status === 401) {
      if (/NOT_FOUND/i.test(reason)) {
        hint = 'Kalshi does not recognize this Key ID. It was deleted, or it belongs to a different Kalshi account (or to the demo environment). Create a fresh key at kalshi.com â†’ Account & security â†’ API keys, then load the new file and its Key ID here.';
      } else if (/SIGNATURE|KEY/i.test(reason)) {
        hint = 'The private key file does not match this Key ID. Use the private key and Key ID from the same Create key step.';
      } else {
        hint = 'Kalshi rejected the credentials (401). Check the Key ID and make sure the key was not deleted.';
      }
    } else if (res.status === 403) {
      hint = 'The key is valid but is missing a permission this action needs. Re-create it with Read + Trade access.';
    }
    const err = new Error(`Kalshi HTTP ${res.status}: ${detail}`);
    err.status = res.status;
    err.code = code;
    err.reason = reason;
    err.hint = hint;
    throw err;
  }
  return data;
}

/** Signed GET â€” used to smoke-test the key (portfolio balance needs auth). */
export async function verifyTradingKey() {
  return signedFetch('GET', '/portfolio/balance');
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

/**
 * 1-minute OHLC candles for a market, in YES cents (0-100).
 * Kalshi returns `end_period_ts` (seconds) plus dollar-string OHLC fields; the
 * candle's chart time is the start of its minute.
 */
export async function fetchCandlesticks(seriesTicker, marketTicker, startMs, endMs) {
  const start = Math.floor(startMs / 1000);
  const end = Math.floor(endMs / 1000);
  const path = `/series/${encodeURIComponent(seriesTicker)}/markets/${encodeURIComponent(marketTicker)}/candlesticks?start_ts=${start}&end_ts=${end}&period_interval=1`;
  const data = await kalshiGet(path);
  return (data.candlesticks || [])
    .map(c => {
      const p = c.price || {};
      const open = num(p.open_dollars);
      const high = num(p.high_dollars);
      const low = num(p.low_dollars);
      const close = num(p.close_dollars);
      const ts = num(c.end_period_ts);
      if (open == null || high == null || low == null || close == null || ts == null) return null;
      // volume: total contracts traded in this candle (used for decision confidence)
      const volume = num(c.volume_fp ?? c.volume ?? c.yes_volume ?? c.trade_volume) ?? 0;
      return {
        time: ts - 60,
        open: +(open * 100).toFixed(2),
        high: +(high * 100).toFixed(2),
        low: +(low * 100).toFixed(2),
        close: +(close * 100).toFixed(2),
        volume: Math.max(0, Math.round(volume)),
      };
    })
    .filter(Boolean);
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
 * Place a limit buy order, signed in the browser with the uploaded key and
 * forwarded through the edge relay.
 *
 * Kalshi v2 takes side-specific price fields (`yes_price` / `no_price`) in cents.
 *
 * @param {Object} params
 * @param {string} params.ticker - Kalshi market ticker
 * @param {string} params.side - 'yes' or 'no'
 * @param {number} params.count - number of contracts
 * @param {number} params.maxPriceCents - limit price in cents (1-99)
 * @returns {Promise<Object>}
 */
export async function placeOrderLive({ ticker, side, count, maxPriceCents }) {
  const px = Math.max(1, Math.min(99, Math.round(maxPriceCents)));
  // V2 quotes everything as YES: buying NO at px is selling YES at 100 - px
  return orderV2({ ticker, side: side === 'yes' ? 'bid' : 'ask', count,
    cents: side === 'yes' ? px : 100 - px, tif: 'good_till_canceled' });
}

/** Kalshi V2 order. side: 'bid' buys YES, 'ask' sells YES. */
export async function orderV2({ ticker, side, count, cents, reduceOnly = false, tif = 'immediate_or_cancel' }) {
  return signedFetch('POST', '/portfolio/events/orders', {
    ticker,
    client_order_id: crypto.randomUUID(),
    side,
    count: String(Math.floor(count)),
    price: (cents / 100).toFixed(4),
    time_in_force: tif,
    self_trade_prevention_type: 'taker_at_cross',
    reduce_only: reduceOnly,
  });
}

export { kalshiGet };


