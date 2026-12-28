# Pricing — Hyperliquid Live Signals

## Apify Pay-Per-Event Model

- **Event:** `run-start` — **$0.005** per run (charged **right after the first item is saved** to the dataset).
- **Zero-result guarantee:** If a run saves 0 items (for example, strict `coins` or `minOiUsd` filter with no matches) or fails before saving the first row, **$0 is charged**.

## Compute & Margin Math (256 MB Default)

- Runtime: 1–3 seconds per run at 256 MB memory (2 JSON POST calls + up to 5 concurrent `l2Book` POST calls, zero browser, zero proxy).
- Apify compute cost at 256 MB (~0.25 CU/hour):
  - Worst-case 10-second run = `(10 / 3600) * 0.25 * $0.30` ≈ **$0.00021** per run.
  - Typical 3-second run ≈ **$0.00006** per run.
- Gross margin at **$0.005** per run:
  - Against worst-case 10s cost ($0.00021): **~23.8x** margin (well above the 3.75x floor).
  - After Apify's 20% Store fee ($0.004 net): **~19.0x** net margin.

## Cloudflare Worker x402 v2 Rail

- Default price: **$0.005 USDC** on Base (`eip155:8453`), configurable via `X402_PRICE_USD`.
- Free endpoints: `GET /health`, `GET /`, `GET /openapi.json`, and MCP `initialize` / `tools/list`.
- Invalid input returns a free `400 Bad Request`. Failed upstream fetches or zero-item responses are never settled.
- Facilitator: Coinbase CDP facilitator (`https://api.cdp.coinbase.com/platform/v2/x402`), configurable via `X402_FACILITATOR_URL`.
- `X402_PAY_TO` is env-driven with no hardcoded fallback; unset or invalid means HTTP 503 and $0 settled.
