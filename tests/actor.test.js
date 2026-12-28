import test from "node:test";
import assert from "node:assert/strict";
import { runActor } from "../src/main.js";

test("Apify Actor: pushes live Hyperliquid rows and charges run-start strictly AFTER first push", async () => {
  const events = [];
  const pushed = [];
  const charges = [];
  let kvOutput = null;

  const mockActor = {
    async getInput() {
      return { mode: "open_interest", coins: ["BTC", "ETH"], topN: 2, includeOrderbook: false };
    },
    async pushData(item) {
      events.push("pushData");
      pushed.push(item);
    },
    async charge(payload) {
      events.push("charge");
      charges.push(payload);
      return { charged: true };
    },
    async setValue(key, val) {
      if (key === "OUTPUT") kvOutput = val;
    },
  };

  const out = await runActor({ actor: mockActor });

  assert.equal(out.pushedCount, 2);
  assert.equal(out.runStartCharged, true);
  assert.equal(pushed.length, 2);
  assert.equal(charges.length, 1);
  assert.deepEqual(charges[0], { eventName: "run-start", count: 1 });
  // Push-then-charge ordering check
  assert.equal(events[0], "pushData");
  assert.equal(events[1], "charge");
  assert.equal(events[2], "pushData");

  // Verify shared Forge core fields
  for (const row of pushed) {
    for (const k of ["product", "price", "currency", "store", "country", "url", "timestamp"]) {
      assert.ok(row[k] !== undefined && row[k] !== null, `Missing core field ${k}`);
    }
  }
  assert.ok(kvOutput && kvOutput.pushedCount === 2);
});

test("Apify Actor FORCED-PUSH-FAILURE test: $0 charged when pushData throws", async () => {
  const charges = [];
  const mockActor = {
    async getInput() {
      return { coins: ["BTC"], includeOrderbook: false };
    },
    async pushData() {
      throw new Error("Simulated dataset push failure");
    },
    async charge(payload) {
      charges.push(payload);
    },
    async setValue() {},
  };

  await assert.rejects(() => runActor({ actor: mockActor }), /Simulated dataset push failure/);
  assert.equal(charges.length, 0, "MUST charge $0 when dataset push fails");
});

test("Apify Actor ZERO-ITEMS test: $0 charged when 0 perpetuals match filter", async () => {
  const pushed = [];
  const charges = [];
  let kvOutput = null;

  const mockActor = {
    async getInput() {
      return { coins: ["NONEXISTENT_COIN_XYZ_999"], includeOrderbook: false };
    },
    async pushData(item) {
      pushed.push(item);
    },
    async charge(payload) {
      charges.push(payload);
    },
    async setValue(key, val) {
      if (key === "OUTPUT") kvOutput = val;
    },
  };

  const out = await runActor({ actor: mockActor });
  assert.equal(out.pushedCount, 0);
  assert.equal(out.runStartCharged, false);
  assert.equal(pushed.length, 0);
  assert.equal(charges.length, 0, "MUST charge $0 when 0 items are saved");
  assert.equal(kvOutput.pushedCount, 0);
});

test("Apify Actor: silently skips charge when run-start event is not priced", async () => {
  const pushed = [];
  const mockActor = {
    async getInput() {
      return { coins: ["BTC"], includeOrderbook: false };
    },
    async pushData(item) {
      pushed.push(item);
    },
    async charge() {
      throw new Error("Event run-start is not priced for this Actor");
    },
    async setValue() {},
  };

  const out = await runActor({ actor: mockActor });
  assert.equal(out.pushedCount, 1);
  assert.equal(out.runStartCharged, false);
  assert.equal(pushed.length, 1);
});
