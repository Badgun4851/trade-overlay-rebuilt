# Kalshi Scalp Overlay

Live Kalshi 15m scalping dashboard. No API key needed for market data — Kalshi's public endpoints are used directly.

## What it shows

| Panel | What you see |
|-------|-------------|
| **Chart** | YES% line chart (Kalshi) + Coinbase BTC price reference (live WebSocket). Dip bands at 25–30%. |
| **Orderbook** | Live YES bid/ask ladder from Kalshi orderbook, with spread and mid price. |
| **Scalp Signals** | Alerts when YES% drops to 25–30% inside the first 3 minutes of a 15m window — the "double dip" scalp zone. Tracks multiplier and P&L per signal. |

## Files

```
index.html        # Main dashboard (Chart / Orderbook / Scalp tabs)
css/styles.css    # All styles
js/kalshi.js      # Kalshi public API client (markets + orderbook)
js/scalper.js     # Dip detection engine (25-30% zone, first 3 min)
js/app.js         # Main app: Coinbase WS + Kalshi polling, dual-scale chart
manifest.json     # PWA manifest
sw.js             # Service worker
icons/            # App icons
_redirects        # Routes /api/kalshi/* to the relay function
netlify/functions/kalshi.js  # Server-side relay to Kalshi (browser CORS workaround)
```

## Kalshi data goes through a relay

Kalshi's API rejects requests that carry a browser `Origin` header (403, no
`Access-Control-Allow-Origin`), so a static page cannot call it directly.
`netlify/functions/kalshi.js` fetches `/api/kalshi/*` from the server (where
CORS does not apply) and returns the JSON unchanged. No API key is needed.

## How it works

1. **Kalshi polling** (every 4s): fetches the open 15m market and its orderbook, calculates YES% from the mid price (best YES bid + best YES ask / 2), and rolls onto the next window automatically at close.
2. **Reference price** (BRTI proxy): Kalshi's 15m markets settle on CF Benchmarks' Real Time Index averaged over the final 60 seconds. That index has no public feed, so the app averages Coinbase + Kraken + Bitstamp (the kind of exchanges BRTI is built from) and keeps a rolling 60-second average — shown next to the target as `60s ±$` ("if it settled now"). The composite prints as the green line on the chart and in the header.
3. **Chart**: YES% is the blue line on the right scale (0–100). Red bands mark the 25–30% dip zone. Reference price is the green line on the left scale, with a single zoom button (fit / 1m / 5m / 15m / 1h).
4. **Scalper**: if YES% touches 25–30% within the first 3 minutes of the window, it fires a BUY YES signal. Tracks multiplier vs entry and exit targets at 45–55% (hit) or 20% (stop).

## Deploy to Netlify

Drag the whole `trade-overlay-rebuilt/` folder onto Netlify, or connect it to a Git repo. Your site will be live at something like:

```
https://your-site.netlify.app
```

## Local testing

Open `index.html` directly in any browser, or serve it with any static server:

```bash
# Python
python -m http.server 8000

# Node (if you have npx)
npx serve .
```

Then open `http://localhost:8000`.

## Disclaimer

This is a data overlay, not a trading bot. It does not place orders on Kalshi. Kalshi market data is public but delayed slightly. Scalping prediction markets involves real risk — you can lose your entire deposit. Not financial advice.
