// Rail 2: Cloudflare Worker x402 v2 + MCP endpoint for Hyperliquid Live Signals.
// Powered by x402-worker-guard (CDP JWT Ed25519/ES256, post-fetch settlement, Ed25519 receipts, 100/100 discovery).
// Imports the exact shared core engine from ../core/index.js.

import { fetchHyperliquidSignals, normalizeOptions } from "../core/index.js";
import {
  CORS_HEADERS,
  jsonResponse,
  resolveReceiptSigningKeys,
  resolveX402Config,
  withX402Payment,
} from "./x402.js";
import { buildOpenApiSpec } from "./openapi.js";
import { handleMcpRequest, MCP_TOOLS } from "./mcp.js";

export const SERVICE_VERSION = "0.1.0";
export const SERVICE_NAME = "hyperliquid-live-signals";
export const SERVICE_DESCRIPTION =
  "Live Hyperliquid perpetual market signals: funding-rate extremes, USD open interest, OI/volume crowding, mark-oracle basis, and L2 orderbook squeeze risk proxies.";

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

function buildWellKnownX402Doc(origin, config, signingKeys = []) {
  const baseAccept = {
    scheme: "exact",
    network: config.network,
    amount: config.amount,
    asset: config.asset,
    maxTimeoutSeconds: config.maxTimeoutSeconds,
    extra: config.extra,
  };
  if (config.payTo) baseAccept.payTo = config.payTo;

  const routes = [
    { path: "/v1/signals", method: "GET", description: "Live Hyperliquid perpetual signals (funding, OI, squeeze risk)" },
    { path: "/v1/signals", method: "POST", description: "Live Hyperliquid perpetual signals via JSON body" },
    { path: "/v1/funding-extremes", method: "GET", description: "Hyperliquid funding-rate extremes ranked by annualized funding %" },
    { path: "/v1/open-interest", method: "GET", description: "Hyperliquid perpetuals ranked by USD open interest & market share" },
    { path: "/v1/squeeze-clusters", method: "GET", description: "Hyperliquid perpetuals ranked by public-data squeeze & thin-book risk score" },
    { path: "/mcp", method: "POST", description: "MCP JSON-RPC 2.0 endpoint (initialize & tools/list free; tools/call x402-gated)" },
  ];

  const doc = {
    x402Version: 2,
    name: SERVICE_NAME,
    version: SERVICE_VERSION,
    description: SERVICE_DESCRIPTION,
    facilitatorUrl: config.facilitatorUrl,
    resources: routes.map((r) => ({
      url: origin + r.path,
      path: r.path,
      method: r.method,
      description: r.description,
      mimeType: "application/json",
      accepts: [{ ...baseAccept }],
    })),
  };
  if (signingKeys.length > 0) {
    doc.signingKeys = signingKeys;
  }
  return doc;
}

function buildWellKnownMcpDoc(origin, config) {
  return {
    schemaVersion: "2025-03-26",
    name: SERVICE_NAME,
    version: SERVICE_VERSION,
    description: SERVICE_DESCRIPTION,
    transport: {
      type: "streamable-http",
      endpoint: origin + "/mcp",
      baseUrl: origin,
    },
    authentication: {
      type: "x402",
      version: 2,
      discoveryUrl: origin + "/.well-known/x402.json",
    },
    tools: MCP_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      endpoint: { method: "POST", url: origin + "/mcp" },
      payment: {
        scheme: "exact",
        network: config.network,
        asset: config.asset,
        amount: config.amount,
      },
      inputSchema: t.inputSchema,
    })),
  };
}

function buildLlmsTxtDoc(origin, config) {
  return [
    `# ${SERVICE_NAME} (${SERVICE_VERSION})`,
    "",
    SERVICE_DESCRIPTION,
    "",
    "## Discovery",
    `- x402 manifest: ${origin}/.well-known/x402.json`,
    `- MCP manifest: ${origin}/.well-known/mcp.json`,
    `- MCP Server Card: ${origin}/.well-known/mcp/server-card.json`,
    `- OpenAPI 3.1: ${origin}/openapi.json`,
    `- Health: ${origin}/health`,
    "",
    "## Paid Endpoints (x402 v2)",
    `- GET|POST ${origin}/v1/signals — ${config.priceUsd} USD (${config.amount} atomic ${config.assetSymbol} on ${config.network})`,
    `- GET ${origin}/v1/funding-extremes — ${config.priceUsd} USD`,
    `- GET ${origin}/v1/open-interest — ${config.priceUsd} USD`,
    `- GET ${origin}/v1/squeeze-clusters — ${config.priceUsd} USD`,
    `- POST ${origin}/mcp — JSON-RPC 2.0 (initialize & tools/list free; tools/call ${config.priceUsd} USD)`,
    "",
    "## Guarantees",
    "- Fail-closed HTTP 503 with $0 settled if X402_PAY_TO is unset/invalid, upstream fails, or 0 perpetuals match.",
    "- Optional Ed25519 signed receipts (X-X402-Receipt / X-X402-Receipt-Sig) verifiable via /.well-known/x402.json.",
    "",
  ].join("\n");
}

async function handlePaidSignals({ request, env, rawOptions, description, fetchImpl, requestBodyBytes }) {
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
    requestBodyBytes,
    resource: {
      url: request.url,
      description,
      mimeType: "application/json",
    },
    executeResource: async () => {
      try {
        const data = await fetchHyperliquidSignals(rawOptions, { fetchImpl });
        // Fail-closed HTTP 503 + $0 settled when 0 items match (never return empty 200)
        if (!data.signals || data.signals.length === 0) {
          return {
            skipSettle: true,
            response: jsonResponse(
              {
                error: "0 matching Hyperliquid perpetuals returned; payment was not settled.",
                code: "EMPTY_RESULT",
                settled: false,
                meta: data.meta,
              },
              503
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
            {
              error: `Upstream Hyperliquid fetch failed: ${err?.message ?? err}`,
              code: "UPSTREAM_UNAVAILABLE",
              settled: false,
            },
            503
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
    const cfg = resolveX402Config(env);
    return jsonResponse({
      status: "ok",
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      x402_configured: cfg.payToCheck.ok,
      network: cfg.network,
      timestamp: new Date().toISOString(),
    });
  }

  if (method === "GET" && path === "/openapi.json") {
    return jsonResponse(buildOpenApiSpec(url.origin, env));
  }

  if (method === "GET" && (path === "/.well-known/x402.json" || path === "/.well-known/x402")) {
    const cfg = resolveX402Config(env);
    const signingKeys = await resolveReceiptSigningKeys(env);
    return jsonResponse(buildWellKnownX402Doc(url.origin, cfg, signingKeys));
  }

  if (method === "GET" && (path === "/.well-known/mcp.json" || path === "/.well-known/mcp/server-card.json")) {
    const cfg = resolveX402Config(env);
    return jsonResponse(buildWellKnownMcpDoc(url.origin, cfg));
  }

  if (method === "GET" && path === "/llms.txt") {
    const cfg = resolveX402Config(env);
    return new Response(buildLlmsTxtDoc(url.origin, cfg), {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        ...CORS_HEADERS,
      },
    });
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
        payToConfigured: cfg.payToCheck.ok,
      };
    } catch {
      paymentInfo = { protocol: "x402", version: 2 };
    }

    return jsonResponse({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      description: SERVICE_DESCRIPTION,
      dataSource: "https://api.hyperliquid.xyz/info",
      payment: paymentInfo,
      endpoints: {
        health: "GET /health",
        openapi: "GET /openapi.json",
        x402Discovery: "GET /.well-known/x402.json",
        mcpDiscovery: "GET /.well-known/mcp.json",
        mcpServerCard: "GET /.well-known/mcp/server-card.json",
        llmsTxt: "GET /llms.txt",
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
    let requestBodyBytes;
    if (method === "GET") {
      rawOptions = parseQueryParams(url);
    } else {
      try {
        const text = await request.text();
        requestBodyBytes = new TextEncoder().encode(text);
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
      requestBodyBytes,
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
