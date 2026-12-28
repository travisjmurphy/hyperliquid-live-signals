// Zero-dependency ESM client for Hyperliquid's public /info API.
// Runs identically in Node.js (Apify Actor) and Cloudflare Workers.
// Public market data only — no API keys, no proxies, no authentication.

export const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info";

/**
 * Execute a POST request against Hyperliquid's public /info endpoint.
 * @param {Record<string, unknown>} payload
 * @param {{ fetchImpl?: typeof fetch, endpoint?: string, timeoutMs?: number }} [opts]
 */
export async function postHyperliquidInfo(payload, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const endpoint = opts.endpoint ?? HYPERLIQUID_INFO_URL;
  const timeoutMs = opts.timeoutMs ?? 15000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Hyperliquid API HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch perpetual universe metadata and live asset contexts.
 */
export async function fetchMetaAndAssetCtxs(opts = {}) {
  const data = await postHyperliquidInfo({ type: "metaAndAssetCtxs" }, opts);
  if (!Array.isArray(data) || data.length < 2 || !Array.isArray(data[0]?.universe) || !Array.isArray(data[1])) {
    throw new Error("Unexpected metaAndAssetCtxs response shape from Hyperliquid");
  }
  return {
    universe: data[0].universe,
    assetCtxs: data[1],
  };
}

/**
 * Fetch predicted next funding rates across venues (HlPerp, BinPerp, BybitPerp).
 * Returns a Map<coin, { hlPerp, binPerp, bybitPerp }>.
 */
export async function fetchPredictedFundings(opts = {}) {
  const data = await postHyperliquidInfo({ type: "predictedFundings" }, opts);
  const map = new Map();
  if (!Array.isArray(data)) return map;

  for (const entry of data) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [coin, venues] = entry;
    if (typeof coin !== "string" || !Array.isArray(venues)) continue;
    const record = {};
    for (const venueEntry of venues) {
      if (!Array.isArray(venueEntry) || venueEntry.length < 2) continue;
      const [venueName, info] = venueEntry;
      if (!info || typeof info !== "object") continue;
      const rate = Number(info.fundingRate);
      const parsed = {
        fundingRate: Number.isFinite(rate) ? rate : null,
        nextFundingTime: typeof info.nextFundingTime === "number" ? info.nextFundingTime : null,
        fundingIntervalHours: typeof info.fundingIntervalHours === "number" ? info.fundingIntervalHours : null,
      };
      if (venueName === "HlPerp") record.hlPerp = parsed;
      else if (venueName === "BinPerp") record.binPerp = parsed;
      else if (venueName === "BybitPerp") record.bybitPerp = parsed;
    }
    map.set(coin, record);
  }
  return map;
}

/**
 * Fetch public L2 orderbook snapshot for a single coin.
 */
export async function fetchL2Book(coin, opts = {}) {
  const data = await postHyperliquidInfo({ type: "l2Book", coin }, opts);
  if (!data || !Array.isArray(data.levels) || data.levels.length < 2) {
    return null;
  }
  return {
    coin: data.coin ?? coin,
    time: typeof data.time === "number" ? data.time : null,
    bids: Array.isArray(data.levels[0]) ? data.levels[0] : [],
    asks: Array.isArray(data.levels[1]) ? data.levels[1] : [],
  };
}

/**
 * Fetch L2 books for multiple coins with bounded concurrency.
 */
export async function fetchL2BooksBatch(coins, opts = {}) {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 5, 8));
  const results = new Map();
  let idx = 0;

  async function worker() {
    while (idx < coins.length) {
      const coin = coins[idx++];
      try {
        const book = await fetchL2Book(coin, opts);
        if (book) results.set(coin, book);
      } catch {
        // Non-fatal: orderbook enrichment is best-effort per coin
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, coins.length) }, () => worker()));
  return results;
}
