/**
 * Tactics / pattern library (v72).
 *
 * Turns the last ~5 hours of 15m windows into named "shapes". Every 15m window
 * is one snapshot; its YES% path is sampled into 8 points and reduced to a
 * delta signature. Identical shapes are merged (count goes up). A shape and its
 * upside-down form are BOTH kept as separate cards (two is not a duplicate),
 * and both feed the same family total, so an inverted snapshot is factored in
 * without throwing the upright one away.
 *
 * The resulting bias is shared with the paper bot and the live bot so their
 * entry decisions use the same history the tactics box shows.
 */

const STORE_KEY = 'kalshi_tactics_v1';
const BIAS_KEY = 'kalshi_tactics_bias_v1';
const LOOKBACK_MS = 5 * 3600 * 1000;
const SNAP_MS = 15 * 60 * 1000;
const POINTS = 8;
const MAX_CARDS = 50;
const THRESH = 0.06; // minimum move (fraction of range) to count as up/down

let store = { v: 1, updatedAt: 0, series: {}, customs: [] };
try {
  const raw = localStorage.getItem(STORE_KEY);
  if (raw) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      store = Object.assign(store, parsed);
      if (!store.series || typeof store.series !== 'object') store.series = {};
      if (!Array.isArray(store.customs)) store.customs = [];
    }
  }
} catch (_) {}

function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (_) {}
}

function saveBias(bias) {
  try { localStorage.setItem(BIAS_KEY, JSON.stringify(bias || {})); } catch (_) {}
}

export function readBias() {
  try { return JSON.parse(localStorage.getItem(BIAS_KEY) || '{}') || {}; } catch (_) { return {}; }
}

// ---------- shape math ----------

function samplePoints(closes) {
  // closes: array of YES% values for one 15m window (1m candles). Return 8
  // evenly spaced points in [0,1] normalised against that window's range.
  if (!closes.length) return null;
  const min = Math.min.apply(null, closes);
  const max = Math.max.apply(null, closes);
  const range = max - min;
  if (range < 0.4) return { pts: new Array(POINTS).fill(0.5), flat: true, range };
  const pts = [];
  for (let i = 0; i < POINTS; i++) {
    const pos = (i / (POINTS - 1)) * (closes.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(closes.length - 1, lo + 1);
    const f = pos - lo;
    const val = closes[lo] * (1 - f) + closes[hi] * f;
    pts.push(Math.max(0, Math.min(1, (val - min) / range)));
  }
  return { pts, flat: false, range };
}

function sigFromPts(pts) {
  let out = '';
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i] - pts[i - 1];
    out += d > THRESH ? '+' : d < -THRESH ? '-' : '0';
  }
  return out;
}

function invertSig(sig) {
  return String(sig).replace(/[+-]/g, ch => (ch === '+' ? '-' : '+'));
}

function invertPts(pts) {
  return pts.map(v => +(1 - v).toFixed(4));
}

function familyKey(sig) {
  const inv = invertSig(sig);
  return sig <= inv ? sig : inv;
}

function nameShape(sig, inverted) {
  const ups = (sig.match(/\+/g) || []).length;
  const downs = (sig.match(/-/g) || []).length;
  const first = sig[0];
  const last = sig[sig.length - 1];
  const mid = sig.slice(2, 5);
  const midDowns = (mid.match(/-/g) || []).length;
  const midUps = (mid.match(/\+/g) || []).length;
  let name;
  if (ups + downs <= 1) name = 'Flat Grind';
  else if (midDowns >= 2 && first === '+' && last === '+') name = 'Dip & Recover';
  else if (midUps >= 2 && first === '-' && last === '-') name = 'Rise & Fade';
  else if (downs >= 4 && ups <= 1) name = 'Steady Drop';
  else if (ups >= 4 && downs <= 1) name = 'Steady Climb';
  else if ((sig.match(/0/g) || []).length >= 4) name = 'Hold / Consolidate';
  else if (first === '-' && last === '+') name = 'V Bottom';
  else if (first === '+' && last === '-') name = 'Peak Top';
  else if ((sig.match(/\+-|\-\+/g) || []).length >= 2) name = 'Whipsaw';
  else if (ups > downs) name = 'Stair Up';
  else if (downs > ups) name = 'Stair Down';
  else name = 'Mixed Path';
  return inverted ? 'Inverted ' + name : name;
}

function dirWord(arrow) {
  return arrow === 'up' ? 'UP' : arrow === 'down' ? 'DOWN' : 'FLAT';
}

// ---------- ingest ----------

function bucketWindows(candles) {
  // Use the 1m YES% candles. Group into fixed 15m buckets (epoch seconds).
  const arr = (candles || [])
    .filter(c => c && isFinite(c.time) && isFinite(c.close))
    .sort((a, b) => a.time - b.time);
  const cutoffSec = Math.floor((Date.now() - LOOKBACK_MS) / 1000);
  const buckets = new Map();
  for (const c of arr) {
    if (c.time < cutoffSec) continue;
    const bucket = Math.floor(c.time / (SNAP_MS / 1000));
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(c.close);
  }
  const out = [];
  for (const [bucket, closes] of buckets) {
    if (closes.length < 4) continue;
    const sampled = samplePoints(closes);
    if (!sampled) continue;
    out.push({ bucket, sig: sigFromPts(sampled.pts), pts: sampled.pts, closes });
  }
  return out.sort((a, b) => a.bucket - b.bucket);
}

function ensurePattern(series, sig, inverted, pts, nameOverride) {
  if (!store.series[series]) store.series[series] = {};
  const map = store.series[series];
  let p = map[sig];
  if (!p) {
    p = map[sig] = {
      sig,
      inverted: !!inverted,
      family: familyKey(sig),
      name: nameOverride || nameShape(sig, inverted),
      pts: pts.slice(),
      count: 0,
      up: 0,
      down: 0,
      flat: 0,
      firstSeen: Date.now(),
    };
  }
  // Keep the freshest point path for drawing, but never lose the count.
  if (pts && pts.length === POINTS) p.pts = pts.slice();
  if (nameOverride) p.name = nameOverride;
  return p;
}

function recordOutcome(patterns, sig, outcome) {
  // outcome of this window: +1 up, -1 down, 0 flat. Applied to the family so
  // upright + inverted shapes both feed the same directional memory.
  const fam = familyKey(sig);
  const inv = invertSig(sig);
  const keys = inv === sig ? [sig] : [sig, inv];
  for (const key of keys) {
    const p = patterns[key];
    if (!p) continue;
    if (outcome > 0) p.up++;
    else if (outcome < 0) p.down++;
    else p.flat++;
  }
  return fam;
}

/**
 * Ingest 5h of 15m snapshots. Returns the current bias for `currentSig` (if
 * the caller supplies one) and persists everything.
 */
export function ingest(series, candles, currentSig) {
  const windows = bucketWindows(candles);
  // Rebuild counts from the window list so a 60s refresh never double-counts.
  // Custom shapes are re-applied below and are never lost.
  const savedCustoms = store.customs.filter(c => c.series === series);
  store.series[series] = {};
  // One pass to create both orientations, one pass to attach outcomes.
  for (const w of windows) {
    ensurePattern(series, w.sig, false, w.pts);
    ensurePattern(series, invertSig(w.sig), true, invertPts(w.pts));
  }
  const map = store.series[series];
  for (const w of windows) {
    const last = w.closes[w.closes.length - 1];
    const first = w.closes[0];
    const outcome = last - first > 0.4 ? 1 : last - first < -0.4 ? -1 : 0;
    // Next window outcome is a better forward signal when available.
    const next = windows.find(x => x.bucket === w.bucket + 1);
    const forwardPts = next ? next.pts : w.pts;
    const forward = forwardPts[forwardPts.length - 1] - forwardPts[0];
    const fwdOutcome = next ? (forward > 0.02 ? 1 : forward < -0.02 ? -1 : 0) : outcome;
    recordOutcome(map, w.sig, fwdOutcome);
    if (map[w.sig]) map[w.sig].count++;
    const inv = invertSig(w.sig);
    if (inv !== w.sig && map[inv]) map[inv].count++;
  }
  // Keep custom shapes that are not regenerated from candles.
  for (const c of savedCustoms) {
    const p = ensurePattern(series, c.sig, false, c.pts, c.name);
    p.custom = true;
  }
  store.updatedAt = Date.now();
  save();

  const bias = biasFor(series, currentSig || (windows.length ? windows[windows.length - 1].sig : null));
  saveBias(bias);
  return bias;
}

/** Bias for a signature (upright key). Upright + inverted are combined. */
export function biasFor(series, sig) {
  if (!sig) return { lean: 0, confidence: 0, name: '-', family: '', samples: 0 };
  const map = store.series[series] || {};
  const fam = familyKey(sig);
  let up = 0, down = 0, flat = 0, samples = 0;
  let name = '';
  for (const key of Object.keys(map)) {
    if (map[key].family !== fam) continue;
    const p = map[key];
    up += p.up || 0;
    down += p.down || 0;
    flat += p.flat || 0;
    samples += p.count || 0;
    if (!p.inverted && !name) name = p.name;
  }
  const total = up + down + flat;
  const lean = up === down ? 0 : up > down ? 1 : -1;
  const confidence = total ? Math.max(up, down) / total : 0;
  return {
    lean,
    confidence: +confidence.toFixed(3),
    name: name || nameShape(sig, false),
    family: fam,
    samples,
    arrow: lean === 1 ? 'up' : lean === -1 ? 'down' : 'flat',
  };
}

/** Bias for the most recently ingested current-window shape. */
export function currentBias(series) {
  return readBias();
}

export function addCustom(series, name, sig, arrow) {
  const cleanSig = String(sig || '').replace(/[^+\-0]/g, '').slice(0, POINTS - 1);
  if (cleanSig.length !== POINTS - 1) return { ok: false, error: 'Use 7 symbols of +, - or 0 (e.g. +0-++-0)' };
  let pts = [0.5];
  for (const ch of cleanSig) {
    pts.push(Math.max(0, Math.min(1, pts[pts.length - 1] + (ch === '+' ? 0.14 : ch === '-' ? -0.14 : 0))));
  }
  if (arrow === 'down') pts = invertPts(pts);
  const cleanName = String(name || '').trim().slice(0, 32) || 'Custom Shape';
  store.customs = store.customs.filter(c => !(c.series === series && c.sig === cleanSig));
  store.customs.push({ series, name: cleanName, sig: cleanSig, pts, arrow });
  save();
  ingest(series, [], cleanSig);
  return { ok: true };
}

// ---------- rendering ----------

function sparkSvg(pts, arrow, count, familyTotal) {
  const w = 96, h = 44, pad = 4;
  const coords = pts.map((v, i) => {
    const x = pad + (i / (pts.length - 1)) * (w - pad * 2);
    const y = pad + (1 - v) * (h - pad * 2);
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  const color = arrow === 'up' ? '#0ecb81' : arrow === 'down' ? '#f6465d' : '#848e9c';
  const arrowGlyph = arrow === 'up' ? '↑' : arrow === 'down' ? '↓' : '→';
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">` +
    `<polyline points="${coords}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<text x="${w - 2}" y="11" text-anchor="end" font-size="11" fill="${color}">${arrowGlyph}</text>` +
    `<text x="2" y="${h - 2}" font-size="9" fill="#848e9c">${count}/${familyTotal}</text>` +
    `</svg>`;
}

function familyTotals(map) {
  const totals = {};
  for (const key of Object.keys(map)) {
    const p = map[key];
    totals[p.family] = (totals[p.family] || 0) + (p.count || 0);
  }
  return totals;
}

export function render(series, mount) {
  if (!mount) return;
  const map = store.series[series] || {};
  const totals = familyTotals(map);
  const patterns = Object.values(map)
    .filter(p => p.count > 0 || p.custom)
    .sort((a, b) => (b.count || 0) - (a.count || 0))
    .slice(0, MAX_CARDS);
  if (!patterns.length) {
    mount.innerHTML = '<div class="tactics-empty">No 15m snapshots yet. Keep the chart open - patterns build from the last 5 hours and appear here automatically.</div>';
    return;
  }
  mount.innerHTML = patterns.map(p => {
    const total = totals[p.family] || p.count || 1;
    const up = p.up || 0, down = p.down || 0;
    const arrow = up === down ? 'flat' : up > down ? 'up' : 'down';
    const conf = up + down ? Math.round(Math.max(up, down) / (up + down) * 100) : 0;
    return `<button class="tactic-card" type="button" data-sig="${p.sig}" title="${p.name} - seen ${p.count || 0} of ${total} snapshots (${dirWord(arrow)} ${conf}%)">` +
      sparkSvg(p.pts || [0.5, 0.5], arrow, p.count || 0, total) +
      `<span class="tactic-name">${p.name}</span>` +
      `<span class="tactic-meta">${p.count || 0}/${total} · ${dirWord(arrow)} ${conf}%</span>` +
      `</button>`;
  }).join('');
}

export function getStats(series) {
  const map = store.series[series] || {};
  const pats = Object.values(map);
  return {
    shapes: pats.filter(p => p.count > 0).length,
    snapshots: pats.reduce((a, p) => a + (p.count || 0), 0) / 2,
    updatedAt: store.updatedAt,
  };
}
