// Zero-dependency x402 v2 HTTP transport implementation for Cloudflare Workers & Node.js.
// Spec headers:
//   402 response: PAYMENT-REQUIRED (base64 JSON PaymentRequired)
//   Paid request: PAYMENT-SIGNATURE (base64 JSON PaymentPayload)
//   200 response: PAYMENT-RESPONSE (base64 JSON SettlementResponse)

export const NETWORK_CONFIG = {
  "eip155:8453": {
    caip2: "eip155:8453",
    alias: "base",
    label: "Base Mainnet",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    assetSymbol: "USDC",
    decimals: 6,
    extra: { name: "USD Coin", version: "2" },
    defaultFacilitator: "https://api.cdp.coinbase.com/platform/v2/x402",
  },
  "eip155:84532": {
    caip2: "eip155:84532",
    alias: "base-sepolia",
    label: "Base Sepolia",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    assetSymbol: "USDC",
    decimals: 6,
    extra: { name: "USDC", version: "2" },
    defaultFacilitator: "https://api.cdp.coinbase.com/platform/v2/x402",
  },
};

const NETWORK_ALIASES = {
  base: "eip155:8453",
  "eip155:8453": "eip155:8453",
  "base-sepolia": "eip155:84532",
  "eip155:84532": "eip155:84532",
};

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, PAYMENT-SIGNATURE, X-PAYMENT",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
};

export function encodeBase64Json(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function decodeBase64Json(b64) {
  const binary = atob(String(b64).trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

export function usdToUsdcAtomic(priceUsd) {
  const str = String(priceUsd ?? "0.005").trim();
  if (!/^\d+(\.\d{1,6})?$/.test(str)) {
    throw new Error(`Invalid X402_PRICE_USD "${str}": must be a positive decimal with up to 6 decimals`);
  }
  const [whole, frac = ""] = str.split(".");
  const padded = (frac + "000000").slice(0, 6);
  const atomic = BigInt(whole) * 1000000n + BigInt(padded);
  if (atomic <= 0n) {
    throw new Error("X402_PRICE_USD must be greater than 0");
  }
  return atomic.toString();
}

export function resolveX402Config(env = {}) {
  const rawNet = String(env.X402_NETWORK ?? env.NETWORK ?? "eip155:8453").trim().toLowerCase();
  const caip2 = NETWORK_ALIASES[rawNet];
  if (!caip2) {
    throw new Error(`Unsupported X402_NETWORK "${rawNet}". Use eip155:8453 (base) or eip155:84532 (base-sepolia).`);
  }
  const net = NETWORK_CONFIG[caip2];
  const payTo = String(env.X402_PAY_TO ?? env.PAY_TO ?? "").trim();
  const priceUsd = String(env.X402_PRICE_USD ?? env.PRICE_USD ?? "0.005").trim();
  const amount = usdToUsdcAtomic(priceUsd);
  const facilitatorUrl = String(env.X402_FACILITATOR_URL ?? env.FACILITATOR_URL ?? net.defaultFacilitator)
    .trim()
    .replace(/\/$/, "");
  const maxTimeoutSeconds = Number(env.X402_MAX_TIMEOUT_SECONDS ?? 60) || 60;

  return {
    network: net.caip2,
    networkAlias: net.alias,
    networkLabel: net.label,
    asset: net.asset,
    assetSymbol: net.assetSymbol,
    extra: net.extra,
    payTo,
    priceUsd,
    amount,
    facilitatorUrl,
    maxTimeoutSeconds,
  };
}

export function buildPaymentRequirements(config) {
  return {
    scheme: "exact",
    network: config.network,
    amount: config.amount,
    asset: config.asset,
    payTo: config.payTo,
    maxTimeoutSeconds: config.maxTimeoutSeconds,
    extra: config.extra,
  };
}

export function buildPaymentRequired({ url, description, mimeType = "application/json", config, error }) {
  return {
    x402Version: 2,
    error: error ?? "PAYMENT-SIGNATURE header is required",
    resource: {
      url,
      description,
      mimeType,
    },
    accepts: [buildPaymentRequirements(config)],
  };
}

export function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export function create402Response(paymentRequired) {
  const encoded = encodeBase64Json(paymentRequired);
  return jsonResponse(paymentRequired, 402, {
    "PAYMENT-REQUIRED": encoded,
  });
}

/**
 * Enforce x402 v2 payment verification before execution and settlement after non-empty success.
 * Never settles if executeResource throws or returns { charge: false }.
 */
export async function withX402Payment({ request, resource, env, executeResource, fetchImpl = globalThis.fetch }) {
  const config = resolveX402Config(env);
  if (!/^0x[a-fA-F0-9]{40}$/.test(config.payTo)) {
    // Fail closed: no payout address configured -> 503, nothing charged or settled.
    return jsonResponse(
      {
        error: "Server misconfigured: X402_PAY_TO must be set to a valid 0x EVM address.",
        charged: false,
      },
      503
    );
  }

  const paymentRequirements = buildPaymentRequirements(config);
  const sigHeader = request.headers.get("PAYMENT-SIGNATURE");

  if (!sigHeader) {
    return create402Response(
      buildPaymentRequired({
        url: resource.url,
        description: resource.description,
        mimeType: resource.mimeType,
        config,
        error: "PAYMENT-SIGNATURE header is required",
      })
    );
  }

  let paymentPayload;
  try {
    paymentPayload = decodeBase64Json(sigHeader);
  } catch {
    return create402Response(
      buildPaymentRequired({
        url: resource.url,
        description: resource.description,
        mimeType: resource.mimeType,
        config,
        error: "Invalid PAYMENT-SIGNATURE header: must be base64-encoded JSON",
      })
    );
  }

  if (!paymentPayload || paymentPayload.x402Version !== 2 || !paymentPayload.payload) {
    return create402Response(
      buildPaymentRequired({
        url: resource.url,
        description: resource.description,
        mimeType: resource.mimeType,
        config,
        error: "Invalid payment payload: x402Version 2 and payload are required",
      })
    );
  }

  // Step 1: Verify payment authorization with facilitator
  let verifyData;
  try {
    const verifyRes = await fetchImpl(`${config.facilitatorUrl}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements,
      }),
    });
    verifyData = await verifyRes.json().catch(() => null);
    if (!verifyRes.ok || !verifyData?.isValid) {
      return create402Response(
        buildPaymentRequired({
          url: resource.url,
          description: resource.description,
          mimeType: resource.mimeType,
          config,
          error: verifyData?.invalidReason ?? verifyData?.error ?? "Payment verification failed",
        })
      );
    }
  } catch (err) {
    return jsonResponse(
      { error: `Facilitator verification error: ${err?.message ?? err}` },
      502
    );
  }

  // Step 2: Execute protected resource before settling
  const resourceOutcome = await executeResource();
  if (resourceOutcome.skipSettle) {
    return resourceOutcome.response;
  }

  // Step 3: Settle payment with facilitator
  let settleData;
  try {
    const settleRes = await fetchImpl(`${config.facilitatorUrl}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements,
      }),
    });
    settleData = await settleRes.json().catch(() => null);
    if (!settleRes.ok || !settleData?.success) {
      return create402Response(
        buildPaymentRequired({
          url: resource.url,
          description: resource.description,
          mimeType: resource.mimeType,
          config,
          error: settleData?.errorReason ?? settleData?.error ?? "Payment settlement failed",
        })
      );
    }
  } catch (err) {
    return jsonResponse(
      { error: `Facilitator settlement error: ${err?.message ?? err}` },
      502
    );
  }

  // Step 4: Attach canonical x402 v2 PAYMENT-RESPONSE receipt header
  const receipt = {
    success: true,
    transaction: settleData.transaction ?? settleData.txHash ?? "",
    network: settleData.network ?? config.network,
    payer: settleData.payer ?? verifyData.payer ?? paymentPayload?.payload?.authorization?.from ?? "",
  };

  const headers = new Headers(resourceOutcome.response.headers);
  headers.set("PAYMENT-RESPONSE", encodeBase64Json(receipt));
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }

  return new Response(resourceOutcome.response.body, {
    status: resourceOutcome.response.status,
    headers,
  });
}
