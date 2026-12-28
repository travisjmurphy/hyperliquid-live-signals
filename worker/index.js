// Rail 2: Cloudflare Worker x402 v2 + MCP endpoint for Hyperliquid Live Signals.
// Imports the exact shared core engine from ../core/index.js.

import { fetchHyperliquidSignals, normalizeOptions } from "../core/index.js";
import { CORS_HEADERS, jsonResponse, resolveX402Config, withX402Payment } from "./x402.js";
import { buildOpenApiSpec } from "./openapi.js";
import { handleMcpRequest } from "./mcp.js";

export const SERVICE_VERSION = "0.1.0";

function parseQueryParams(url, forcedMode = null) {
  const sp = url.searchParams;
  const raw = {};
  if (forcedMode) raw.mode = forcedMode;
  else if (sp.has("mode")) raw.mode = sp.get("mode");

  if (sp.has("coins")) raw.coins = sp.get("coins");
  if (sp.has("minOiUsd")) raw.minOiUsd = sp.get("minOiUsd");
  if (sp.has("topN")) raw.topN = sp.get("topN");
  if (sp.has("includeOrderbook")) raw.includeOrderbook = sp.get("includeOrderbook");
  if (sp.has("orderbookLimit")) raw.orderbookLimit = Number(sp.get("orderbookLimit"));
  return raw;
}

async function handlePaidSignals({ request, env, rawOptions, description, fetchImpl }) {
  // Validate input before requiring payment (invalid requests return free 400)
  try {
    normalizeOptions(rawOptions);
  } catch (err) {
    return jsonResponse({ error: err?.message ?? "Invalid request parameters" }, 400);
  }

  return withX402Payment({
    request,
    env,
    fetchImpl,
    resource: {
      url: request.url,
      description,
      mimeType: "application/json",
    },
    executeResource: async () => {
      try {
        const data = await fetchHyperliquidSignals(rawOptions, { fetchImpl });
        // Never settle payment if 0 items matched (matches our zero-result billing guarantee)
        if (!data.signals || data.signals.length === 0) {
          return {
            skipSettle: true,
            response: jsonResponse(
              {
                ...data,
                billingNote: "0 matching perpetuals returned; payment was not settled.",
              },
              200
            ),
          };
        }
        return {
          skipSettle: false,
          response: jsonResponse(data, 200),
        };
      } catch (err) {
        return {
          skipSettle: true,
          response: jsonResponse(
            { error: `Upstream Hyperliquid fetch failed: ${err?.message ?? err}` },
            502
          ),
        };
      }
    },
  });
}

export async function handleRequest(request, env = {}, _ctx = undefined, runtimeOpts = {}) {
  const fetchImpl = runtimeOpts.fetchImpl ?? globalThis.fetch;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (method === "GET" && path === "/health") {
    return jsonResponse({
      status: "ok",
      service: "hyperliquid-live-signals",
      version: SERVICE_VERSION,
      timestamp: new Date().toISOString(),
    });
  }

  if (method === "GET" && path === "/openapi.json") {
    return jsonResponse(buildOpenApiSpec(url.origin, env));
  }

  if (method === "GET" && path === "/") {
    let paymentInfo = null;
    try {
      const cfg = resolveX402Config(env);
      paymentInfo = {
        protocol: "x402",
        version: 2,
        network: cfg.network,
        asset: cfg.asset,
        assetSymbol: cfg.assetSymbol,
        priceUsd: cfg.priceUsd,
        payToConfigured: /^0x[a-fA-F0-9]{40}$/.test(cfg.payTo),
      };
    } catch {
      paymentInfo = { protocol: "x402", version: 2 };
    }

    return jsonResponse({
      service: "hyperliquid-live-signals",
      version: SERVICE_VERSION,
      description:
        "Live Hyperliquid perpetual market signals: funding-rate extremes, USD open interest, OI/volume crowding, mark-oracle basis, and L2 orderbook squeeze risk proxies.",
      dataSource: "https://api.hyperliquid.xyz/info",
      payment: paymentInfo,
      endpoints: {
        health: "GET /health",
        openapi: "GET /openapi.json",
        mcp: "POST /mcp",
        signals: "GET|POST /v1/signals",
        fundingExtremes: "GET /v1/funding-extremes",
        openInterest: "GET /v1/open-interest",
        squeezeClusters: "GET /v1/squeeze-clusters",
      },
    });
  }

  if (path === "/v1/signals" && (method === "GET" || method === "POST")) {
    let rawOptions;
    if (method === "GET") {
      rawOptions = parseQueryParams(url);
    } else {
      try {
        const text = await request.text();
        rawOptions = text.trim() ? JSON.parse(text) : {};
      } catch {
        return jsonResponse({ error: "Invalid JSON request body" }, 400);
      }
    }
    return handlePaidSignals({
      request,
      env,
      rawOptions,
      description: "Live Hyperliquid perpetual signals (funding, OI, squeeze risk)",
      fetchImpl,
    });
  }

  if (method === "GET" && path === "/v1/funding-extremes") {
    return handlePaidSignals({
      request,
      env,
      rawOptions: parseQueryParams(url, "funding_extremes"),
      description: "Hyperliquid funding-rate extremes ranked by annualized funding %",
      fetchImpl,
    });
  }

  if (method === "GET" && path === "/v1/open-interest") {
    return handlePaidSignals({
      request,
      env,
      rawOptions: parseQueryParams(url, "open_interest"),
      description: "Hyperliquid perpetuals ranked by USD open interest & market share",
      fetchImpl,
    });
  }

  if (method === "GET" && path === "/v1/squeeze-clusters") {
    return handlePaidSignals({
      request,
      env,
      rawOptions: parseQueryParams(url, "squeeze_clusters"),
      description: "Hyperliquid perpetuals ranked by public-data squeeze & thin-book risk score",
      fetchImpl,
    });
  }

  if (method === "POST" && path === "/mcp") {
    return handleMcpRequest({ request, env, fetchImpl });
  }

  return jsonResponse({ error: `Not Found: ${method} ${path}` }, 404);
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
