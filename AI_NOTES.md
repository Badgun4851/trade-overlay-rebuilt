# Notes for AI assistants (read before editing; not shown on the site)

## Done (2026-12-12)
- Scalp signals are tied to their own market and settle on the official result.
- Alert needs YES at 25–30%, within 2¢ for 30s, in the first 3 minutes.
- Paper P&L: entry at ask, exit at bid, minus estimated fees. Log key is v3.
- Sound and vibration on alert.
- Kalshi error messages show the real reason instead of [object Object].
- Short ticker label ("BTC 15m") and smaller ticker button on phones.
- Resting-orders strip: top-5 depth, biggest order in top 10, spot vs target, gap per minute.

## To do
- Kalshi key check returns 401; confirm the cause from the new error message.
- Place Order picks the side automatically; let the user choose, and add cancel for open orders.
- "Pred" scores a 30s move, not the window result.
- Private key sits unencrypted in localStorage.
- Ideas: recent window results, typical move for the time left (from history).

## Rules
- Keep it mobile first. Add only features that help read the 15m window.
- Do not copy other sites' text or branding.
- Never commit keys. Do not enable live trading without the user asking.

## Repo layout (2026-12-12)
- The live app is js/app.js (loaded by index.html). Root app.js is a duplicate upload; edit js/app.js.
- Kalshi supports RSA-PSS and Ed25519 keys; the dashboard auto-detects both.
- Kalshi 401 NOT_FOUND means the Key ID is unknown/deleted, not a signing bug. It must be re-created on kalshi.com (Account & security → API keys).
- Candlestick mode shows the current 15m session only (old bars are pruned); line mode keeps 12h.
- Chart badges (% call, pair alert) are positioned inside the plot pane, not over the price axis.
