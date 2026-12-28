# Hyperliquid Live Signals

Live perpetual market signals from Hyperliquid's public `/info` API: **funding-rate extremes**, **USD open interest**, **OI-to-volume crowding**, **mark-vs-oracle basis**, and **public L2 orderbook squeeze risk proxies**.

Built for trading bots, research agents, and market dashboards. Zero API keys, zero proxies, zero login walls — public exchange market data only.

## What You Get (Per Perpetual Row)

Every output row includes standard core fields (`product`, `price`, `currency`, `store`, `country`, `url`, `timestamp`) plus structured Hyperliquid signals:

| Field | Description |
| --- | --- |
| `coin` | Perpetual symbol (e.g., `BTC`, `ETH`, `SOL`) |
| `markPx` / `oraclePx` / `midPx` | Current mark, oracle, and mid prices in USD |
| `fundingRate1h` / `fundingAnnualizedPct` | Current 1-hour funding rate and annualized APR (`rate * 24 * 365 * 100`) |
| `predictedFunding1h` | Hyperliquid predicted next 1h funding rate (plus Binance/Bybit predicted rates when available) |
| `fundingZScore` / `fundingPercentile` | Cross-sectional z-score and percentile across all active Hyperliquid perpetuals |
| `fundingExtreme` / `crowdingDirection` | Boolean extreme flag (`|z| >= 1.5` or `|APR| >= 50%`) and `long_crowded` / `short_crowded` / `neutral` |
| `openInterestUsd` / `volume24hUsd` / `oiToVolume24hRatio` | Dollar open interest, 24h notional volume, and crowding ratio |
| `oiSharePct` | Share of total Hyperliquid perpetual open interest (%) |
| `markOracleBasisBps` | Mark-vs-oracle divergence in basis points |
| `squeezeDirection` / `squeezeRiskScore` | Transparent 0–100 public-data squeeze risk proxy (`long_squeeze_risk`, `short_squeeze_risk`, or `balanced`) |
| `orderbook` | Optional public L2 book summary for top-ranked coins (±1%/±2% USD depth, spread bps, imbalance, thin side) |

## Methodology & Transparency

All squeeze and liquidation cluster scores are **derived strictly from public market data** (hourly funding rates, open interest, 24h volume, mark-vs-oracle basis, max leverage, and public L2 orderbook depth). They are **not** private exchange liquidation books or user position records.

## Input Options

- `mode`: `"all"` (default), `"funding_extremes"`, `"open_interest"`, or `"squeeze_clusters"`
- `coins`: optional list of symbols (e.g., `["BTC", "ETH", "SOL"]`)
- `minOiUsd`: minimum USD open interest filter (default `0`)
- `topN`: max rows to return, 1–250 (default `25`)
- `includeOrderbook`: enrich top flagged coins with public L2 orderbook depth (default `true`)
- `orderbookLimit`: max coins to fetch L2 books for, 0–10 (default `5`)

## Also Available as an x402 v2 + MCP Endpoint

The exact same zero-dependency core engine powers the Cloudflare Worker in `worker/` with:
- `GET /v1/signals`, `GET /v1/funding-extremes`, `GET /v1/open-interest`, `GET /v1/squeeze-clusters` (x402 v2 Base USDC pay-per-call)
- `POST /mcp` (JSON-RPC 2.0 MCP server)
- `GET /openapi.json` and `GET /health` (free discovery & health check)

Worker x402 defaults (staged, not deployed):
- Network: Base mainnet (`eip155:8453`), USDC.
- Facilitator: Coinbase CDP facilitator `https://api.cdp.coinbase.com/platform/v2/x402`, configurable via `X402_FACILITATOR_URL`. CDP verify/settle need the `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` Worker secrets; this Worker does not yet attach CDP auth headers, so that must be added before a live deploy.
- `X402_PAY_TO`: read from the environment only, with no hardcoded fallback. If it is unset or invalid, paid routes fail closed with HTTP 503 and nothing is settled. Deploy target: the active onchain wallet `0x26abdbd6cfc29e49dae97643ea979677744a6866`, supplied at deploy time via `--var` or `wrangler secret put`.

## Legal & Privacy

Reads only public, unauthenticated Hyperliquid market data endpoints (`https://api.hyperliquid.xyz/info`). Collects no personal data, no wallet addresses, and no private account information.
