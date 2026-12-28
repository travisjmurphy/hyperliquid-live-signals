// OpenAPI 3.1 specification for the Hyperliquid Live Signal Endpoint (/openapi.json).

import { resolveX402Config } from "./x402.js";

export function buildOpenApiSpec(origin, env = {}) {
  let x402Meta;
  try {
    const cfg = resolveX402Config(env);
    x402Meta = {
      version: 2,
      scheme: "exact",
      network: cfg.network,
      asset: cfg.asset,
      assetSymbol: cfg.assetSymbol,
      priceUsd: cfg.priceUsd,
      amountAtomic: cfg.amount,
      payTo: cfg.payTo || "env:X402_PAY_TO",
      headers: {
        paymentRequired: "PAYMENT-REQUIRED",
        paymentSignature: "PAYMENT-SIGNATURE",
        paymentResponse: "PAYMENT-RESPONSE",
      },
    };
  } catch {
    x402Meta = { version: 2, scheme: "exact", network: "eip155:8453" };
  }

  const queryParams = [
    {
      name: "coins",
      in: "query",
      required: false,
      description: "Comma-separated perpetual symbols (e.g. BTC,ETH,SOL). Omit to scan all active perps.",
      schema: { type: "string" },
    },
    {
      name: "minOiUsd",
      in: "query",
      required: false,
      description: "Minimum USD open interest filter.",
      schema: { type: "number", minimum: 0, default: 0 },
    },
    {
      name: "topN",
      in: "query",
      required: false,
      description: "Maximum number of rows to return (1-250).",
      schema: { type: "integer", minimum: 1, maximum: 250, default: 25 },
    },
    {
      name: "includeOrderbook",
      in: "query",
      required: false,
      description: "Enrich top flagged coins with public L2 orderbook depth (±1%/±2% around mark).",
      schema: { type: "boolean", default: true },
    },
  ];

  const paidResponses = {
    "200": {
      description: "Live Hyperliquid perpetual signals with x402 v2 settlement receipt.",
      headers: {
        "PAYMENT-RESPONSE": {
          description: "Base64-encoded x402 v2 SettlementResponse JSON receipt.",
          schema: { type: "string" },
        },
      },
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/SignalResponse" },
        },
      },
    },
    "400": {
      description: "Invalid query or body parameters (free, no payment required).",
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: { error: { type: "string" } },
          },
        },
      },
    },
    "402": {
      description: "Payment Required (x402 v2 Base USDC).",
      headers: {
        "PAYMENT-REQUIRED": {
          description: "Base64-encoded x402 v2 PaymentRequired JSON object.",
          schema: { type: "string" },
        },
      },
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/PaymentRequired" },
        },
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Hyperliquid Live Signal Endpoint",
      version: "0.1.0",
      description:
        "Real-time perpetual market signals from Hyperliquid's public /info API: funding-rate extremes, USD open interest, OI/volume crowding, mark-vs-oracle basis, and public L2 orderbook squeeze risk proxies. Pay-per-call via x402 v2 (Base USDC) or MCP.",
    },
    servers: [{ url: origin }],
    "x-x402": x402Meta,
    paths: {
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Free health check",
          responses: {
            "200": {
              description: "Service health status",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      status: { type: "string" },
                      service: { type: "string" },
                      version: { type: "string" },
                      timestamp: { type: "string", format: "date-time" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          operationId: "getOpenApi",
          summary: "Free OpenAPI 3.1 specification",
          responses: { "200": { description: "OpenAPI JSON document" } },
        },
      },
      "/v1/signals": {
        get: {
          operationId: "getSignals",
          summary: "All Hyperliquid perpetual signals (x402 v2 paid)",
          parameters: [
            {
              name: "mode",
              in: "query",
              required: false,
              schema: {
                type: "string",
                enum: ["all", "funding_extremes", "open_interest", "squeeze_clusters"],
                default: "all",
              },
            },
            ...queryParams,
          ],
          responses: paidResponses,
        },
        post: {
          operationId: "postSignals",
          summary: "Query Hyperliquid perpetual signals with JSON body (x402 v2 paid)",
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SignalQuery" },
              },
            },
          },
          responses: paidResponses,
        },
      },
      "/v1/funding-extremes": {
        get: {
          operationId: "getFundingExtremes",
          summary: "Top funding-rate extremes ranked by annualized funding % (x402 v2 paid)",
          parameters: queryParams,
          responses: paidResponses,
        },
      },
      "/v1/open-interest": {
        get: {
          operationId: "getOpenInterest",
          summary: "Perpetuals ranked by USD open interest & market share (x402 v2 paid)",
          parameters: queryParams,
          responses: paidResponses,
        },
      },
      "/v1/squeeze-clusters": {
        get: {
          operationId: "getSqueezeClusters",
          summary: "Perpetuals ranked by public-data squeeze & thin-book risk score (x402 v2 paid)",
          parameters: queryParams,
          responses: paidResponses,
        },
      },
      "/mcp": {
        post: {
          operationId: "mcpJsonRpc",
          summary: "MCP JSON-RPC 2.0 endpoint (initialize & tools/list free; tools/call x402 v2 paid)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["jsonrpc", "method"],
                  properties: {
                    jsonrpc: { type: "string", enum: ["2.0"] },
                    id: { type: ["string", "number", "null"] },
                    method: { type: "string", enum: ["initialize", "tools/list", "tools/call"] },
                    params: { type: "object" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "JSON-RPC 2.0 response" },
            "402": paidResponses["402"],
          },
        },
      },
    },
    components: {
      schemas: {
        SignalQuery: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["all", "funding_extremes", "open_interest", "squeeze_clusters"],
              default: "all",
            },
            coins: { type: "array", items: { type: "string" } },
            minOiUsd: { type: "number", minimum: 0, default: 0 },
            topN: { type: "integer", minimum: 1, maximum: 250, default: 25 },
            includeOrderbook: { type: "boolean", default: true },
            orderbookLimit: { type: "integer", minimum: 0, maximum: 10, default: 5 },
          },
        },
        SignalRow: {
          type: "object",
          properties: {
            product: { type: "string" },
            price: { type: "number" },
            currency: { type: "string" },
            store: { type: "string" },
            country: { type: "string" },
            url: { type: "string" },
            timestamp: { type: "string", format: "date-time" },
            coin: { type: "string" },
            markPx: { type: "number" },
            oraclePx: { type: ["number", "null"] },
            fundingRate1h: { type: "number" },
            fundingAnnualizedPct: { type: "number" },
            predictedFunding1h: { type: ["number", "null"] },
            fundingZScore: { type: "number" },
            fundingPercentile: { type: "number" },
            fundingExtreme: { type: "boolean" },
            crowdingDirection: { type: "string" },
            openInterestUsd: { type: "number" },
            volume24hUsd: { type: "number" },
            oiToVolume24hRatio: { type: ["number", "null"] },
            oiSharePct: { type: "number" },
            markOracleBasisBps: { type: ["number", "null"] },
            squeezeDirection: { type: "string" },
            squeezeRiskScore: { type: "number" },
            orderbook: { type: ["object", "null"] },
            liquidationClusterNote: { type: "string" },
          },
        },
        SignalResponse: {
          type: "object",
          properties: {
            meta: { type: "object" },
            signals: { type: "array", items: { $ref: "#/components/schemas/SignalRow" } },
          },
        },
        PaymentRequired: {
          type: "object",
          properties: {
            x402Version: { type: "integer", const: 2 },
            error: { type: "string" },
            resource: { type: "object" },
            accepts: { type: "array", items: { type: "object" } },
          },
        },
      },
    },
  };
}
