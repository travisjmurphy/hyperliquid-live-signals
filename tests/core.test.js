import test from "node:test";
import assert from "node:assert/strict";
import { fetchHyperliquidSignals, normalizeOptions } from "../core/index.js";
import { computeSignals, attachOrderbookSignal } from "../core/signals.js";

test("normalizeOptions validates inputs and rejects invalid parameters", () => {
  const defaults = normalizeOptions({});
  assert.equal(defaults.mode, "all");
  assert.equal(defaults.coins, null);
  assert.equal(defaults.minOiUsd, 0);
  assert.equal(defaults.topN, 25);
  assert.equal(defaults.includeOrderbook, true);

  const custom = normalizeOptions({
    mode: "funding_extremes",
    coins: "btc, eth ,sol",
    minOiUsd: "1000000",
    topN: 10,
    includeOrderbook: "false",
  });
  assert.deepEqual(custom.coins, ["BTC", "ETH", "SOL"]);
  assert.equal(custom.minOiUsd, 1000000);
  assert.equal(custom.includeOrderbook, false);

  assert.throws(() => normalizeOptions({ mode: "bogus" }), /Invalid mode/);
  assert.throws(() => normalizeOptions({ topN: 999 }), /topN/);
  assert.throws(() => normalizeOptions({ minOiUsd: -5 }), /minOiUsd/);
});

test("computeSignals + attachOrderbookSignal produces deterministic formulas", () => {
  const universe = [
    { name: "BTC", maxLeverage: 40 },
    { name: "MEME", maxLeverage: 20 },
    { name: "DEAD", maxLeverage: 10, isDelisted: true },
  ];
  const assetCtxs = [
    {
      funding: "0.0000125",
      openInterest: "1000",
      prevDayPx: "50000",
      dayNtlVlm: "50000000",
      premium: "0.0001",
      oraclePx: "50000",
      markPx: "50010",
      midPx: "50005",
    },
    {
      funding: "0.0005",
      openInterest: "10000000",
      prevDayPx: "1.0",
      dayNtlVlm: "2000000",
      premium: "0.004",
      oraclePx: "1.0",
      markPx: "1.005",
      midPx: "1.004",
    },
    {
      funding: "0",
      openInterest: "0",
      prevDayPx: "1",
      dayNtlVlm: "0",
      premium: "0",
      oraclePx: "1",
      markPx: "1",
      midPx: "1",
    },
  ];

  const { signals, summary } = computeSignals({
    universe,
    assetCtxs,
    timestamp: "2026-12-28T07:00:00.000Z",
  });

  assert.equal(summary.activePerpsCount, 2);
  const meme = signals.find((s) => s.coin === "MEME");
  assert.ok(meme);
  assert.equal(meme.product, "MEME-PERP");
  assert.equal(meme.store, "Hyperliquid");
  assert.equal(meme.fundingExtreme, true);
  assert.equal(meme.crowdingDirection, "long_crowded");
  assert.equal(meme.squeezeDirection, "long_squeeze_risk");
  assert.ok(meme.markOracleBasisBps > 49 && meme.markOracleBasisBps < 51);
  assert.ok(meme.squeezeRiskScore > 50);

  const enriched = attachOrderbookSignal(meme, {
    coin: "MEME",
    time: 1798442741556,
    bids: [{ px: "1.000", sz: "10000", n: 5 }],
    asks: [{ px: "1.010", sz: "50000", n: 10 }],
  });
  assert.ok(enriched.orderbook);
  assert.equal(enriched.orderbook.thinSide, "bid_thin");
  assert.ok(enriched.orderbook.orderbookImbalance < 0);
  assert.ok(enriched.squeezeRiskScore >= meme.squeezeRiskScore);
});

test("LIVE Hyperliquid API: fetchHyperliquidSignals returns real perps, funding, OI, squeeze & L2 books", async () => {
  const res = await fetchHyperliquidSignals({
    mode: "all",
    topN: 10,
    includeOrderbook: true,
    orderbookLimit: 5,
  });

  assert.ok(res.meta.activePerpsCount > 100, `Expected >100 active perps, got ${res.meta.activePerpsCount}`);
  assert.ok(res.meta.totalOpenInterestUsd > 100_000_000, "Expected total OI > $100M");
  assert.equal(res.signals.length, 10);
  assert.equal(res.meta.orderbookEnrichedCount, 5);

  const first = res.signals[0];
  assert.equal(first.store, "Hyperliquid");
  assert.equal(first.currency, "USD");
  assert.ok(first.markPx > 0);
  assert.ok(first.orderbook !== null);
  assert.ok(typeof first.squeezeRiskScore === "number");

  // Also test coin filter + funding_extremes mode
  const majors = await fetchHyperliquidSignals({
    mode: "open_interest",
    coins: ["BTC", "ETH", "SOL"],
    includeOrderbook: false,
  });
  assert.equal(majors.signals.length, 3);
  assert.equal(majors.signals[0].coin, "BTC");
  assert.equal(majors.signals[0].orderbook, null);
});
