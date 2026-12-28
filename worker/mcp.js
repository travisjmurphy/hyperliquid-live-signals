// JSON-RPC 2.0 MCP endpoint handler for Hyperliquid Live Signals.
// initialize and tools/list are free discovery calls.
// tools/call is x402 v2 paywalled via withX402Payment.

import { fetchHyperliquidSignals, normalizeOptions } from "../core/index.js";
import { jsonResponse, withX402Payment } from "./x402.js";

const COMMON_INPUT_PROPS = {
  coins: {
    type: "array",
    items: { type: "string" },
    description: "Optional list of perpetual symbols (e.g. ['BTC', 'ETH', 'SOL']).",
  },
  minOiUsd: {
    type: "number",
    minimum: 0,
    description: "Minimum USD open interest filter.",
  },
  topN: {
    type: "integer",
    minimum: 1,
    maximum: 250,
    description: "Maximum number of perpetual rows to return (default 25).",
  },
  includeOrderbook: {
    type: "boolean",
    description: "Include public L2 orderbook depth metrics for top flagged coins (default true).",
  },
};

export const MCP_TOOLS = [
  {
    name: "hyperliquid_signals",
    description:
      "Fetch live Hyperliquid perpetual signals (funding extremes, USD open interest, mark-oracle basis, and public L2 squeeze risk proxies). Requires x402 v2 Base USDC payment.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["all", "funding_extremes", "open_interest", "squeeze_clusters"],
          description: "Signal sorting/focus mode.",
        },
        ...COMMON_INPUT_PROPS,
      },
    },
  },
  {
    name: "hyperliquid_funding_extremes",
    description:
      "Fetch Hyperliquid perpetuals ranked by highest absolute annualized funding rate and cross-sectional z-score. Requires x402 v2 Base USDC payment.",
    inputSchema: {
      type: "object",
      properties: COMMON_INPUT_PROPS,
    },
  },
  {
    name: "hyperliquid_open_interest",
    description:
      "Fetch Hyperliquid perpetuals ranked by USD open interest, 24h volume, OI/volume ratio, and market share. Requires x402 v2 Base USDC payment.",
    inputSchema: {
      type: "object",
      properties: COMMON_INPUT_PROPS,
    },
  },
  {
    name: "hyperliquid_squeeze_clusters",
    description:
      "Fetch Hyperliquid perpetuals ranked by public-data squeeze risk score (funding extremity, OI/volume crowding, mark-oracle basis, and L2 orderbook thinning). Requires x402 v2 Base USDC payment.",
    inputSchema: {
      type: "object",
      properties: COMMON_INPUT_PROPS,
    },
  },
];

const TOOL_MODE_MAP = {
  hyperliquid_signals: null,
  hyperliquid_funding_extremes: "funding_extremes",
  hyperliquid_open_interest: "open_interest",
  hyperliquid_squeeze_clusters: "squeeze_clusters",
};

function rpcResult(id, result) {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, result }, 200);
}

function rpcError(id, code, message, status = 200) {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
}

export async function handleMcpRequest({ request, env, fetchImpl }) {
  let rawBodyText = "";
  let body;
  try {
    rawBodyText = await request.text();
    body = JSON.parse(rawBodyText);
  } catch {
    return rpcError(null, -32700, "Parse error: invalid JSON body", 400);
  }

  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpcError(body?.id ?? null, -32600, "Invalid Request: jsonrpc '2.0' and method are required", 400);
  }

  const { id, method, params } = body;

  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: "2025-03-26",
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "hyperliquid-live-signals",
        version: "0.1.0",
      },
    });
  }

  if (method === "notifications/initialized" || method === "ping") {
    return rpcResult(id, {});
  }

  if (method === "tools/list") {
    return rpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    if (!toolName || !(toolName in TOOL_MODE_MAP)) {
      return rpcError(id, -32602, `Unknown tool "${toolName}"`, 400);
    }

    const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const forcedMode = TOOL_MODE_MAP[toolName];
    const queryInput = forcedMode ? { ...args, mode: forcedMode } : args;

    // Validate input BEFORE payment so invalid requests stay free
    try {
      normalizeOptions(queryInput);
    } catch (err) {
      return rpcError(id, -32602, err?.message ?? "Invalid tool arguments", 400);
    }

    return withX402Payment({
      request,
      env,
      fetchImpl,
      requestBodyBytes: new TextEncoder().encode(rawBodyText),
      resource: {
        url: request.url,
        description: `MCP tools/call: ${toolName}`,
        mimeType: "application/json",
      },
      executeResource: async () => {
        try {
          const data = await fetchHyperliquidSignals(queryInput, { fetchImpl });
          if (data.signals.length === 0) {
            return {
              skipSettle: true,
              response: rpcError(id, -32000, "0 matching Hyperliquid perpetuals returned; payment was not settled.", 503),
            };
          }
          return {
            skipSettle: false,
            response: rpcResult(id, {
              content: [{ type: "text", text: JSON.stringify(data) }],
              structuredContent: data,
              isError: false,
            }),
          };
        } catch (err) {
          return {
            skipSettle: true,
            response: rpcError(id, -32603, `Hyperliquid upstream error: ${err?.message ?? err}`, 503),
          };
        }
      },
    });
  }

  return rpcError(id, -32601, `Method not found: ${method}`, 400);
}
