// Shared Core Engine entrypoint for Hyperliquid Live Signal Endpoint.
// Used identically by Rail 1 (Apify Actor) and Rail 2 (Cloudflare Worker x402 v2 + MCP).

import {
  fetchMetaAndAssetCtxs,
  fetchPredictedFundings,
  fetchL2BooksBatch,
} from "./hyperliquid.js";
import {
  computeSignals,
  attachOrderbookSignal,
  VALID_MODES,
  SIGNAL_METHODOLOGY,
} from "./signals.js";

export { VALID_MODES, SIGNAL_METHODOLOGY } from "./signals.js";
export { HYPERLIQUID_INFO_URL } from "./hyperliquid.js";

/**
 * Validate and normalize query options.
 * Throws an Error with statusCode = 400 on invalid input.
 */
export function normalizeOptions(input = {}) {
  const mode = input.mode ?? "all";
  if (!VALID_MODES.includes(mode)) {
    const err = new Error(`Invalid mode "${mode}". Must be one of: ${VALID_MODES.join(", ")}`);
    err.statusCode = 400;
    throw err;
  }

  let coins = null;
  if (input.coins !== undefined && input.coins !== null && input.coins !== "") {
    const rawList = Array.isArray(input.coins)
      ? input.coins
      : String(input.coins).split(",");
    coins = rawList
      .map((c) => String(c).trim().toUpperCase())
      .filter(Boolean);
    if (coins.length > 100) {
      const err = new Error("coins list cannot exceed 100 symbols");
      err.statusCode = 400;
      throw err;
    }
    if (coins.length === 0) coins = null;
  }

  const minOiUsd = input.minOiUsd !== undefined && input.minOiUsd !== "" ? Number(input.minOiUsd) : 0;
  if (!Number.isFinite(minOiUsd) || minOiUsd < 0) {
    const err = new Error("minOiUsd must be a non-negative number");
    err.statusCode = 400;
    throw err;
  }

  const topN = input.topN !== undefined && input.topN !== "" ? Number(input.topN) : 25;
  if (!Number.isInteger(topN) || topN < 1 || topN > 250) {
    const err = new Error("topN must be an integer between 1 and 250");
    err.statusCode = 400;
    throw err;
  }

  const includeOrderbook =
    input.includeOrderbook === undefined
      ? true
      : typeof input.includeOrderbook === "boolean"
        ? input.includeOrderbook
        : String(input.includeOrderbook).toLowerCase() !== "false";

  const orderbookLimit = Math.max(
    0,
    Math.min(
      Number.isInteger(input.orderbookLimit) ? input.orderbookLimit : 5,
      10
    )
  );

  return {
    mode,
    coins,
    minOiUsd,
    topN,
    includeOrderbook,
    orderbookLimit,
  };
}

/**
 * Fetch live Hyperliquid market data and compute structured signals.
 * @param {object} [rawOptions]
 * @param {{ fetchImpl?: typeof fetch, endpoint?: string, timeoutMs?: number }} [runtimeOpts]
 */
export async function fetchHyperliquidSignals(rawOptions = {}, runtimeOpts = {}) {
  const options = normalizeOptions(rawOptions);
  const timestamp = new Date().toISOString();

  const [{ universe, assetCtxs }, predictedMap] = await Promise.all([
    fetchMetaAndAssetCtxs(runtimeOpts),
    fetchPredictedFundings(runtimeOpts).catch(() => new Map()),
  ]);

  const { signals, summary } = computeSignals({
    universe,
    assetCtxs,
    predictedMap,
    timestamp,
  });

  let filtered = signals;

  if (options.coins) {
    const coinSet = new Set(options.coins);
    filtered = filtered.filter((s) => coinSet.has(s.coin.toUpperCase()));
  }

  if (options.minOiUsd > 0) {
    filtered = filtered.filter((s) => (s.openInterestUsd ?? 0) >= options.minOiUsd);
  }

  // Sort according to requested mode
  if (options.mode === "funding_extremes") {
    filtered.sort(
      (a, b) =>
        Math.abs(b.fundingAnnualizedPct ?? 0) - Math.abs(a.fundingAnnualizedPct ?? 0)
    );
  } else if (options.mode === "open_interest") {
    filtered.sort((a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0));
  } else if (options.mode === "squeeze_clusters") {
    filtered.sort((a, b) => (b.squeezeRiskScore ?? 0) - (a.squeezeRiskScore ?? 0));
  } else {
    // "all": prioritize highest squeeze risk, tie-break by open interest USD
    filtered.sort(
      (a, b) =>
        (b.squeezeRiskScore ?? 0) - (a.squeezeRiskScore ?? 0) ||
        (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0)
    );
  }

  let selected = filtered.slice(0, options.topN);

  // Best-effort L2 orderbook enrichment for top-N flagged coins (capped for low latency)
  let orderbookEnrichedCount = 0;
  if (options.includeOrderbook && options.orderbookLimit > 0 && selected.length > 0) {
    const toEnrich = selected.slice(0, options.orderbookLimit).map((s) => s.coin);
    const books = await fetchL2BooksBatch(toEnrich, runtimeOpts);
    selected = selected.map((s) => {
      const book = books.get(s.coin);
      if (!book) return s;
      orderbookEnrichedCount++;
      return attachOrderbookSignal(s, book);
    });
  }

  return {
    meta: {
      source: "hyperliquid-public-info-api",
      mode: options.mode,
      filters: {
        coins: options.coins,
        minOiUsd: options.minOiUsd,
        topN: options.topN,
        includeOrderbook: options.includeOrderbook,
      },
      returnedCount: selected.length,
      matchedCount: filtered.length,
      orderbookEnrichedCount,
      ...summary,
      methodology: SIGNAL_METHODOLOGY,
    },
    signals: selected,
  };
}
