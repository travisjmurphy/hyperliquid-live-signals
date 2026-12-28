// Deterministic, transparent signal computation for Hyperliquid perpetuals.
// Every metric is computed strictly from public Hyperliquid API responses.
// Squeeze/liquidation cluster scores are public-data proxies (not private exchange liquidation books).

export const VALID_MODES = ["all", "funding_extremes", "open_interest", "squeeze_clusters"];

export const SIGNAL_METHODOLOGY = {
  dataSource: "Hyperliquid public /info API (metaAndAssetCtxs, predictedFundings, l2Book)",
  fundingAnnualization: "fundingRate1h * 24 * 365 * 100 (Hyperliquid settles funding hourly)",
  fundingExtremeRule: "|fundingZScore| >= 1.5 OR |fundingAnnualizedPct| >= 50%",
  squeezeRiskScoreFormula:
    "0-100 composite: funding extremity (0-40) + OI/24h-volume crowding (0-25) + mark-vs-oracle basis divergence (0-20) + maxLeverage/L2-depth thinning (0-15)",
  liquidationClusterDisclaimer:
    "Derived strictly from public funding rates, open interest, mark-oracle basis, and public L2 orderbook depth; not private exchange liquidation books.",
};

function round(val, decimals = 6) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Analyze a public L2 orderbook snapshot around the mark price.
 */
export function analyzeOrderbook(book, markPx, openInterestUsd) {
  if (!book || !Number.isFinite(markPx) || markPx <= 0) return null;

  let bidDepth1PctUsd = 0;
  let bidDepth2PctUsd = 0;
  let askDepth1PctUsd = 0;
  let askDepth2PctUsd = 0;
  let bestBid = null;
  let bestAsk = null;

  for (const level of book.bids) {
    const px = toNum(level.px);
    const sz = toNum(level.sz);
    if (px === null || sz === null || px <= 0 || sz <= 0) continue;
    if (bestBid === null || px > bestBid) bestBid = px;
    const distPct = ((markPx - px) / markPx) * 100;
    if (distPct >= -0.05 && distPct <= 1.0) bidDepth1PctUsd += px * sz;
    if (distPct >= -0.05 && distPct <= 2.0) bidDepth2PctUsd += px * sz;
  }

  for (const level of book.asks) {
    const px = toNum(level.px);
    const sz = toNum(level.sz);
    if (px === null || sz === null || px <= 0 || sz <= 0) continue;
    if (bestAsk === null || px < bestAsk) bestAsk = px;
    const distPct = ((px - markPx) / markPx) * 100;
    if (distPct >= -0.05 && distPct <= 1.0) askDepth1PctUsd += px * sz;
    if (distPct >= -0.05 && distPct <= 2.0) askDepth2PctUsd += px * sz;
  }

  const total2Pct = bidDepth2PctUsd + askDepth2PctUsd;
  const orderbookImbalance = total2Pct > 0 ? (bidDepth2PctUsd - askDepth2PctUsd) / total2Pct : 0;
  const spreadBps = bestBid && bestAsk && bestBid > 0 ? ((bestAsk - bestBid) / markPx) * 10000 : null;
  const depthToOiRatioPct = openInterestUsd > 0 ? (total2Pct / openInterestUsd) * 100 : null;

  let thinSide = "balanced";
  if (orderbookImbalance <= -0.2) thinSide = "bid_thin";
  else if (orderbookImbalance >= 0.2) thinSide = "ask_thin";

  return {
    bookTimestampMs: book.time,
    bestBid: round(bestBid, 6),
    bestAsk: round(bestAsk, 6),
    spreadBps: round(spreadBps, 2),
    bidDepth1PctUsd: round(bidDepth1PctUsd, 2),
    askDepth1PctUsd: round(askDepth1PctUsd, 2),
    bidDepth2PctUsd: round(bidDepth2PctUsd, 2),
    askDepth2PctUsd: round(askDepth2PctUsd, 2),
    orderbookImbalance: round(orderbookImbalance, 4),
    depthToOiRatioPct: round(depthToOiRatioPct, 4),
    thinSide,
  };
}

/**
 * Compute all Hyperliquid signals across the active perpetual universe.
 */
export function computeSignals({ universe, assetCtxs, predictedMap = new Map(), timestamp }) {
  const isoTs = timestamp ?? new Date().toISOString();
  const rawItems = [];

  const count = Math.min(universe.length, assetCtxs.length);
  for (let i = 0; i < count; i++) {
    const meta = universe[i];
    const ctx = assetCtxs[i];
    if (!meta || !ctx || meta.isDelisted) continue;

    const coin = String(meta.name ?? "").trim();
    if (!coin) continue;

    const markPx = toNum(ctx.markPx);
    if (markPx === null || markPx <= 0) continue;

    const oraclePx = toNum(ctx.oraclePx);
    const midPx = toNum(ctx.midPx);
    const prevDayPx = toNum(ctx.prevDayPx);
    const fundingRate1h = toNum(ctx.funding) ?? 0;
    const openInterestBase = toNum(ctx.openInterest) ?? 0;
    const openInterestUsd = openInterestBase * markPx;
    const volume24hUsd = toNum(ctx.dayNtlVlm) ?? 0;
    const premium = toNum(ctx.premium);
    const maxLeverage = toNum(meta.maxLeverage) ?? 1;

    const markOracleBasisBps =
      oraclePx !== null && oraclePx > 0 ? ((markPx - oraclePx) / oraclePx) * 10000 : null;
    const priceChange24hPct =
      prevDayPx !== null && prevDayPx > 0 ? ((markPx - prevDayPx) / prevDayPx) * 100 : null;
    const oiToVolume24hRatio = volume24hUsd > 0 ? openInterestUsd / volume24hUsd : null;

    const pred = predictedMap.get(coin) ?? null;
    const predictedFunding1h = pred?.hlPerp?.fundingRate ?? null;
    const nextFundingTimeMs = pred?.hlPerp?.nextFundingTime ?? null;
    const binancePredictedFunding = pred?.binPerp?.fundingRate ?? null;
    const bybitPredictedFunding = pred?.bybitPerp?.fundingRate ?? null;

    rawItems.push({
      coin,
      markPx,
      oraclePx,
      midPx,
      prevDayPx,
      priceChange24hPct,
      fundingRate1h,
      fundingAnnualizedPct: fundingRate1h * 24 * 365 * 100,
      predictedFunding1h,
      nextFundingTimeMs,
      binancePredictedFunding,
      bybitPredictedFunding,
      openInterestBase,
      openInterestUsd,
      volume24hUsd,
      oiToVolume24hRatio,
      premium,
      markOracleBasisBps,
      maxLeverage,
    });
  }

  // Universe-wide statistics for funding z-score, percentile, and OI share
  const totalOpenInterestUsd = rawItems.reduce((acc, item) => acc + item.openInterestUsd, 0);
  const totalVolume24hUsd = rawItems.reduce((acc, item) => acc + item.volume24hUsd, 0);

  const fundingValues = rawItems.map((r) => r.fundingRate1h);
  const fundingMean =
    fundingValues.length > 0 ? fundingValues.reduce((a, b) => a + b, 0) / fundingValues.length : 0;
  const fundingVariance =
    fundingValues.length > 0
      ? fundingValues.reduce((acc, v) => acc + (v - fundingMean) ** 2, 0) / fundingValues.length
      : 0;
  const fundingStd = Math.sqrt(fundingVariance);

  const sortedFunding = [...fundingValues].sort((a, b) => a - b);

  function percentileRank(val) {
    if (sortedFunding.length <= 1) return 50;
    let below = 0;
    let equal = 0;
    for (const v of sortedFunding) {
      if (v < val) below++;
      else if (v === val) equal++;
    }
    return ((below + 0.5 * equal) / sortedFunding.length) * 100;
  }

  const signals = rawItems.map((item) => {
    const fundingZScore = fundingStd > 0 ? (item.fundingRate1h - fundingMean) / fundingStd : 0;
    const fundingPercentile = percentileRank(item.fundingRate1h);
    const fundingExtreme = Math.abs(fundingZScore) >= 1.5 || Math.abs(item.fundingAnnualizedPct) >= 50;

    let crowdingDirection = "neutral";
    if (item.fundingRate1h > 0.000015) crowdingDirection = "long_crowded";
    else if (item.fundingRate1h < -0.000015) crowdingDirection = "short_crowded";

    const oiSharePct = totalOpenInterestUsd > 0 ? (item.openInterestUsd / totalOpenInterestUsd) * 100 : 0;

    // Transparent 0-100 squeeze risk proxy score
    const fundingComponent = Math.min(40, (Math.abs(fundingZScore) / 3) * 40);
    const crowdingComponent = Math.min(25, ((item.oiToVolume24hRatio ?? 0) / 3) * 25);
    const basisComponent = Math.min(20, (Math.abs(item.markOracleBasisBps ?? 0) / 50) * 20);
    const leverageComponent = Math.min(15, (item.maxLeverage / 50) * 15);
    const squeezeRiskScore = Math.min(
      100,
      fundingComponent + crowdingComponent + basisComponent + leverageComponent
    );

    let squeezeDirection = "balanced";
    if (item.fundingRate1h > 0.000015 || (item.markOracleBasisBps ?? 0) > 10) {
      squeezeDirection = "long_squeeze_risk";
    } else if (item.fundingRate1h < -0.000015 || (item.markOracleBasisBps ?? 0) < -10) {
      squeezeDirection = "short_squeeze_risk";
    }

    return {
      // Shared Forge core fields
      product: `${item.coin}-PERP`,
      price: round(item.markPx, 6),
      currency: "USD",
      store: "Hyperliquid",
      country: "GLOBAL",
      url: `https://app.hyperliquid.xyz/trade/${encodeURIComponent(item.coin)}`,
      timestamp: isoTs,

      // Hyperliquid market & funding signals
      coin: item.coin,
      markPx: round(item.markPx, 6),
      oraclePx: round(item.oraclePx, 6),
      midPx: round(item.midPx, 6),
      priceChange24hPct: round(item.priceChange24hPct, 2),
      maxLeverage: item.maxLeverage,

      fundingRate1h: round(item.fundingRate1h, 8),
      fundingRateBps1h: round(item.fundingRate1h * 10000, 4),
      fundingAnnualizedPct: round(item.fundingAnnualizedPct, 2),
      predictedFunding1h: round(item.predictedFunding1h, 8),
      nextFundingTime: item.nextFundingTimeMs ? new Date(item.nextFundingTimeMs).toISOString() : null,
      binancePredictedFunding: round(item.binancePredictedFunding, 8),
      bybitPredictedFunding: round(item.bybitPredictedFunding, 8),
      fundingZScore: round(fundingZScore, 3),
      fundingPercentile: round(fundingPercentile, 2),
      fundingExtreme,
      crowdingDirection,

      // Open interest & liquidity signals
      openInterestBase: round(item.openInterestBase, 4),
      openInterestUsd: round(item.openInterestUsd, 2),
      volume24hUsd: round(item.volume24hUsd, 2),
      oiToVolume24hRatio: round(item.oiToVolume24hRatio, 4),
      oiSharePct: round(oiSharePct, 4),

      // Squeeze / liquidation cluster risk proxy (public data only)
      markOracleBasisBps: round(item.markOracleBasisBps, 2),
      premiumBps: item.premium !== null ? round(item.premium * 10000, 2) : null,
      squeezeDirection,
      squeezeRiskScore: round(squeezeRiskScore, 2),
      orderbook: null,
      liquidationClusterNote: SIGNAL_METHODOLOGY.liquidationClusterDisclaimer,
    };
  });

  return {
    signals,
    summary: {
      activePerpsCount: signals.length,
      totalOpenInterestUsd: round(totalOpenInterestUsd, 2),
      totalVolume24hUsd: round(totalVolume24hUsd, 2),
      fundingMean1h: round(fundingMean, 8),
      fundingStd1h: round(fundingStd, 8),
      fundingExtremesCount: signals.filter((s) => s.fundingExtreme).length,
      timestamp: isoTs,
    },
  };
}

/**
 * Enrich a signal row with L2 orderbook analysis and refine squeezeRiskScore.
 */
export function attachOrderbookSignal(signal, book) {
  const ob = analyzeOrderbook(book, signal.markPx, signal.openInterestUsd);
  if (!ob) return signal;

  // Refine squeeze risk slightly if book depth is thin relative to OI (< 2% of OI within ±2%)
  let bonus = 0;
  if (ob.depthToOiRatioPct !== null && ob.depthToOiRatioPct < 2) {
    bonus = Math.min(10, (2 - ob.depthToOiRatioPct) * 5);
  }
  const adjustedScore = round(Math.min(100, (signal.squeezeRiskScore ?? 0) + bonus), 2);

  return {
    ...signal,
    squeezeRiskScore: adjustedScore,
    orderbook: ob,
  };
}
