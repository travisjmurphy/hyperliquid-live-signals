import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../worker/index.js";
import { encodeBase64Json, decodeBase64Json } from "../worker/x402.js";

const TEST_ENV = {
  X402_NETWORK: "eip155:8453",
  X402_PAY_TO: "0x1111111111111111111111111111111111111111",
  X402_PRICE_USD: "0.005",
  X402_FACILITATOR_URL: "https://facilitator.test",
};

const VALID_PAYMENT_HEADER = encodeBase64Json({
  x402Version: 2,
  payload: {
    signature: "0x" + "ab".repeat(65),
    authorization: {
      from: "0x2222222222222222222222222222222222222222",
      to: TEST_ENV.X402_PAY_TO,
      value: "5000",
      validAfter: "0",
      validBefore: "9999999999",
      nonce: "0x" + "01".repeat(32),
    },
  },
});

function createFacilitatorAwareFetch({ verifyValid = true, settleSuccess = true } = {}) {
  const calls = { verify: 0, settle: 0, hyperliquid: 0 };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://facilitator.test/verify")) {
      calls.verify++;
      return new Response(
        JSON.stringify(
          verifyValid
            ? { isValid: true, payer: "0x2222222222222222222222222222222222222222" }
            : { isValid: false, invalidReason: "invalid_signature" }
        ),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.startsWith("https://facilitator.test/settle")) {
      calls.settle++;
      return new Response(
        JSON.stringify(
          settleSuccess
            ? {
                success: true,
                transaction: "0x" + "cd".repeat(32),
                network: "eip155:8453",
                payer: "0x2222222222222222222222222222222222222222",
              }
            : { success: false, errorReason: "insufficient_funds" }
        ),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    calls.hyperliquid++;
    return globalThis.fetch(url, init);
  };
  return { fetchImpl, calls };
}

test("Worker free endpoints: /health, /, and /openapi.json", async () => {
  const healthRes = await handleRequest(new Request("https://hl.test/health"), TEST_ENV);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, "ok");
  assert.equal(health.service, "hyperliquid-live-signals");

  const rootRes = await handleRequest(new Request("https://hl.test/"), TEST_ENV);
  assert.equal(rootRes.status, 200);
  const root = await rootRes.json();
  assert.equal(root.endpoints.openapi, "GET /openapi.json");
  assert.equal(root.endpoints.mcp, "POST /mcp");
  assert.equal(root.payment.network, "eip155:8453");
  assert.equal(root.payment.payToConfigured, true);

  const specRes = await handleRequest(new Request("https://hl.test/openapi.json"), TEST_ENV);
  assert.equal(specRes.status, 200);
  const spec = await specRes.json();
  assert.equal(spec.openapi, "3.1.0");
  assert.equal(spec["x-x402"].network, "eip155:8453");
  assert.equal(spec["x-x402"].asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.ok(spec.paths["/v1/signals"]);
  assert.ok(spec.paths["/v1/funding-extremes"]);
  assert.ok(spec.paths["/v1/open-interest"]);
  assert.ok(spec.paths["/v1/squeeze-clusters"]);
  assert.ok(spec.paths["/mcp"]);
});

test("Worker returns free 400 on invalid input before requiring payment", async () => {
  const res = await handleRequest(new Request("https://hl.test/v1/signals?topN=999"), TEST_ENV);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /topN/);
});

test("Worker unpaid request returns 402 with canonical x402 v2 PAYMENT-REQUIRED header", async () => {
  const res = await handleRequest(new Request("https://hl.test/v1/signals?coins=BTC"), TEST_ENV);
  assert.equal(res.status, 402);

  const header = res.headers.get("PAYMENT-REQUIRED");
  assert.ok(header, "PAYMENT-REQUIRED header must be present");
  assert.ok(header.length < 8190, "PAYMENT-REQUIRED header must be under 8,190 bytes");

  const decoded = decodeBase64Json(header);
  assert.equal(decoded.x402Version, 2);
  assert.equal(decoded.accepts.length, 1);
  assert.equal(decoded.accepts[0].scheme, "exact");
  assert.equal(decoded.accepts[0].network, "eip155:8453");
  assert.equal(decoded.accepts[0].asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(decoded.accepts[0].payTo, TEST_ENV.X402_PAY_TO);
  assert.equal(decoded.accepts[0].amount, "5000");

  const body = await res.json();
  assert.equal(body.x402Version, 2);
});

test("Worker rejects malformed or unverified payment with 402 and never settles", async () => {
  const badHeaderRes = await handleRequest(
    new Request("https://hl.test/v1/signals", {
      headers: { "PAYMENT-SIGNATURE": "not-valid-base64!!!" },
    }),
    TEST_ENV
  );
  assert.equal(badHeaderRes.status, 402);

  const { fetchImpl, calls } = createFacilitatorAwareFetch({ verifyValid: false });
  const rejectedRes = await handleRequest(
    new Request("https://hl.test/v1/signals?coins=BTC", {
      headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HEADER },
    }),
    TEST_ENV,
    undefined,
    { fetchImpl }
  );
  assert.equal(rejectedRes.status, 402);
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 0);
  assert.equal(calls.hyperliquid, 0);
});

test("Worker paid GET/POST endpoints settle via facilitator and return live Hyperliquid data + PAYMENT-RESPONSE", async () => {
  const { fetchImpl, calls } = createFacilitatorAwareFetch();

  // GET /v1/signals with L2 orderbook
  const res = await handleRequest(
    new Request("https://hl.test/v1/signals?coins=BTC,ETH&includeOrderbook=true", {
      headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HEADER },
    }),
    TEST_ENV,
    undefined,
    { fetchImpl }
  );
  assert.equal(res.status, 200);
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 1);

  const receiptHeader = res.headers.get("PAYMENT-RESPONSE");
  assert.ok(receiptHeader, "PAYMENT-RESPONSE receipt header must be present");
  const receipt = decodeBase64Json(receiptHeader);
  assert.equal(receipt.success, true);
  assert.equal(receipt.network, "eip155:8453");
  assert.ok(receipt.transaction.startsWith("0x"));
  assert.equal(receipt.payer, "0x2222222222222222222222222222222222222222");

  const data = await res.json();
  assert.equal(data.signals.length, 2);
  assert.ok(data.signals[0].orderbook !== null);

  // Focused endpoints + POST /v1/signals
  const postRes = await handleRequest(
    new Request("https://hl.test/v1/signals", {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": VALID_PAYMENT_HEADER },
      body: JSON.stringify({ mode: "funding_extremes", topN: 3, includeOrderbook: false }),
    }),
    TEST_ENV,
    undefined,
    { fetchImpl }
  );
  assert.equal(postRes.status, 200);
  assert.ok(postRes.headers.get("PAYMENT-RESPONSE"));
  const postData = await postRes.json();
  assert.equal(postData.meta.mode, "funding_extremes");
  assert.equal(postData.signals.length, 3);

  for (const [path, expectedMode] of [
    ["/v1/funding-extremes?topN=3&includeOrderbook=false", "funding_extremes"],
    ["/v1/open-interest?topN=3&includeOrderbook=false", "open_interest"],
    ["/v1/squeeze-clusters?topN=3&includeOrderbook=false", "squeeze_clusters"],
  ]) {
    const r = await handleRequest(
      new Request(`https://hl.test${path}`, {
        headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HEADER },
      }),
      TEST_ENV,
      undefined,
      { fetchImpl }
    );
    assert.equal(r.status, 200);
    assert.ok(r.headers.get("PAYMENT-RESPONSE"));
    const body = await r.json();
    assert.equal(body.meta.mode, expectedMode);
    assert.equal(body.signals.length, 3);
  }
});

test("Worker does NOT settle payment when 0 perpetuals match", async () => {
  const { fetchImpl, calls } = createFacilitatorAwareFetch();
  const res = await handleRequest(
    new Request("https://hl.test/v1/signals?coins=NONEXISTENT_COIN_XYZ&includeOrderbook=false", {
      headers: { "PAYMENT-SIGNATURE": VALID_PAYMENT_HEADER },
    }),
    TEST_ENV,
    undefined,
    { fetchImpl }
  );
  assert.equal(res.status, 200);
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 0, "MUST NOT settle payment on 0-result response");
  assert.equal(res.headers.get("PAYMENT-RESPONSE"), null);
});

test("Worker /mcp JSON-RPC 2.0: free initialize & tools/list, x402-gated tools/call", async () => {
  // 1. initialize (free)
  const initRes = await handleRequest(
    new Request("https://hl.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    TEST_ENV
  );
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.id, 1);
  assert.equal(initJson.result.serverInfo.name, "hyperliquid-live-signals");

  // 2. tools/list (free)
  const listRes = await handleRequest(
    new Request("https://hl.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }),
    TEST_ENV
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.result.tools.length, 4);

  // 3. tools/call unpaid -> 402
  const unpaidCall = await handleRequest(
    new Request("https://hl.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hyperliquid_squeeze_clusters", arguments: { topN: 3, includeOrderbook: false } },
      }),
    }),
    TEST_ENV
  );
  assert.equal(unpaidCall.status, 402);
  assert.ok(unpaidCall.headers.get("PAYMENT-REQUIRED"));

  // 4. tools/call paid -> 200 + live signals + PAYMENT-RESPONSE
  const { fetchImpl, calls } = createFacilitatorAwareFetch();
  const paidCall = await handleRequest(
    new Request("https://hl.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": VALID_PAYMENT_HEADER,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "hyperliquid_funding_extremes", arguments: { topN: 3, includeOrderbook: false } },
      }),
    }),
    TEST_ENV,
    undefined,
    { fetchImpl }
  );
  assert.equal(paidCall.status, 200);
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 1);
  assert.ok(paidCall.headers.get("PAYMENT-RESPONSE"));
  const paidJson = await paidCall.json();
  assert.equal(paidJson.id, 4);
  assert.equal(paidJson.result.structuredContent.signals.length, 3);
});
