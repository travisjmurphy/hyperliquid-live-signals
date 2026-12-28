// Rail 1: Apify pay-per-event Actor for Hyperliquid Live Signals.
// Uses the exact shared core engine from ../core/index.js.
// Billing guard: push-then-charge — run-start is charged ONCE only after the first successful dataset push.
// If 0 items are saved or dataset push fails, $0 is charged.

import { fetchHyperliquidSignals } from "../core/index.js";

async function safeCharge(actor, eventName, count = 1, log = console) {
  if (typeof actor?.charge !== "function") return { charged: false, reason: "no_charge_fn" };
  try {
    const res = await actor.charge({ eventName, count });
    return { charged: true, result: res };
  } catch (err) {
    const msg = String(err?.message ?? err);
    // If event is not priced in this environment (e.g. local run or free tier), skip silently.
    if (/not priced|unknown event|not configured|not found/i.test(msg)) {
      return { charged: false, reason: "event_not_priced" };
    }
    log.warn(`[billing] charge("${eventName}") failed (continuing): ${msg}`);
    return { charged: false, reason: "charge_error", error: msg };
  }
}

/**
 * Core Actor runner, injectable for unit and forced-push-failure tests.
 * @param {{ actor: any, fetchSignals?: typeof fetchHyperliquidSignals, log?: Console }} deps
 */
export async function runActor({ actor, fetchSignals = fetchHyperliquidSignals, log = console }) {
  const input = (await actor.getInput()) ?? {};
  const result = await fetchSignals(input);

  const items = Array.isArray(result?.signals) ? result.signals : [];
  let pushedCount = 0;
  let runStartCharged = false;

  if (items.length === 0) {
    log.info("No matching Hyperliquid perpetual signals found; 0 items pushed, $0 charged.");
    await actor.setValue("OUTPUT", {
      meta: result.meta,
      pushedCount: 0,
      runStartCharged: false,
    });
    return { pushedCount: 0, runStartCharged: false, meta: result.meta };
  }

  // Push-then-charge: push first item(s), only charge run-start AFTER push succeeds.
  for (const item of items) {
    await actor.pushData(item);
    pushedCount++;

    if (!runStartCharged) {
      const chargeRes = await safeCharge(actor, "run-start", 1, log);
      runStartCharged = chargeRes.charged;
    }
  }

  await actor.setValue("OUTPUT", {
    meta: result.meta,
    pushedCount,
    runStartCharged,
  });

  log.info(`Saved ${pushedCount} Hyperliquid signal rows (active perps: ${result.meta.activePerpsCount}).`);
  return { pushedCount, runStartCharged, meta: result.meta };
}

// Direct execution entrypoint when launched by Apify or `node src/main.js`
const isDirectRun =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isDirectRun) {
  const { Actor } = await import("apify");
  await Actor.init();
  try {
    await runActor({ actor: Actor });
  } finally {
    await Actor.exit();
  }
}
