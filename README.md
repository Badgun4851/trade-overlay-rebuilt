# Kalshi Scalp Overlay

Live Kalshi 15m scalping dashboard. No API key needed for market data — Kalshi's public endpoints are read through a small edge relay.

**Live:** https://trade-overlay-rebuilt.pages.dev

## What it shows

| Panel | What you see |
|-------|-------------|
| **Chart** | YES% line chart (Kalshi, updated every second) + BRTI-proxy BTC price reference (live WebSocket). Dip bands at 25–30%. |
| **Orderbook** | Live YES bid/ask ladder from Kalshi orderbook, with spread and mid price. |
| **Scalp Signals** | Alerts when YES% drops to 25–30% inside the first 3 minutes of a 15m window — the "double dip" scalp zone. Tracks multiplier and P&L per signal. |

## Files

```
index.html        # Main dashboard (Chart / Orderbook / Scalp tabs)
css/styles.css    # All styles
js/kalshi.js      # Kalshi public API client (markets + orderbook)
js/scalper.js     # Dip detection engine (25-30% zone, first 3 min)
js/app.js         # Main app: reference-price feeds + Kalshi polling, dual-scale chart
manifest.json     # PWA manifest
sw.js             # Service worker
icons/            # App icons
functions/api/kalshi/[[path]].js  # Cloudflare Pages Function relay to Kalshi
```

## Kalshi data goes through a relay

Kalshi's API rejects requests that carry a browser `Origin` header (403, no
`Access-Control-Allow-Origin`), so a static page cannot call it directly.
`functions/api/kalshi/[[path]].js` fetches `/api/kalshi/*` from the edge (where
CORS does not apply) and returns the JSON unchanged. No API key is needed.

## How it works

1. **Kalshi polling** (every 1s, paused when the tab is hidden): fetches the open 15m market and its orderbook, calculates YES% from the mid price (best YES bid + best YES ask / 2), and rolls onto the next window automatically at close.
2. **Reference price** (BRTI proxy): Kalshi's 15m markets settle on CF Benchmarks' Real Time Index averaged over the final 60 seconds. That index has no public feed, so the app averages Coinbase + Kraken + Bitstamp (the kind of exchanges BRTI is built from) and keeps a rolling 60-second average — shown next to the target as `60s ±$` ("if it settled now"). The composite prints as the green line on the chart and in the header.
3. **Chart**: YES% is the blue line and NO% is the red line on the right scale (0–100). Red bands mark the 25–30% dip zone. Reference price is the green line on the left scale; the Kalshi settlement target is a dashed yellow line, with a single zoom button (fit / 1m / 5m / 15m / 1h). The YES/NO pair also drives an in-chart alert: `⚡ near cross` when the gap shrinks to ≤8 pts (46/54), and `↔ 1.5×` when one side pulls 50% ahead of the other (60/40); the window bar shows the live `Gap:` in points and ratio.
4. **Prediction badge + journal**: a light-bulb tag rides the green reference line and shows the order-book's directional odds (`💡 62% spike` / `💡 58% drop`), from the top-5 YES-bid vs YES-ask depth imbalance. It glows amber while YES% is inside the dip zone. Each call is snapshotted every 5s and scored against the reference price 30s later; misses nudge a per-asset calibration bias (and flash the badge red), so the odds keep adapting. The window bar shows the rolling hit rate (`Pred: 62% · 12/20`), and `↺` logs a manual correction when a call was clearly wrong during a momentum move. Recent calls and corrections are kept in the **Prediction Log** on the Scalp tab (saved in localStorage across reloads). It is a heuristic, not a guarantee.
5. **Scalper**: if YES% touches 25–30% within the first 3 minutes of the window, it fires a BUY YES signal. Tracks the value multiple vs entry and exit targets at 45–55% (hit) or 20% (stop).

## Deploy to Cloudflare Pages

1. Push this folder to a GitHub repo.
2. Cloudflare dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
3. Pick the repo. Framework preset **None**, build command empty, build output directory **.**
4. Deploy. The site lands at `https://<project>.pages.dev`; `functions/api/kalshi/*` is picked up automatically.

## Local testing

A static server is enough for the UI, but `/api/kalshi/*` only exists on
Cloudflare Pages. To test locally with live data, use the Pages runtime:

```bash
npx wrangler pages dev .
```

Then open the printed `http://localhost:8788` URL.

## Disclaimer

This is a data overlay, not a trading bot. It does not place orders on Kalshi. Kalshi market data is public but delayed slightly. Scalping prediction markets involves real risk — you can lose your entire deposit. Not financial advice.
