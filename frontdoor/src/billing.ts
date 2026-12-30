import { createHmac, timingSafeEqual } from "node:crypto";
import type { FrontdoorConfig } from "./types.js";

export type CheckoutSessionResult = {
  provider: "mock" | "stripe";
  checkoutUrl: string;
  sessionId: string;
  expiresAtMs?: number;
};

export type BillingWebhookEvent = {
  provider: "mock" | "stripe";
  eventId: string;
  eventType: string;
  serverId?: string;
  payload: Record<string, unknown>;
};

function normalizePlanId(raw: string | undefined): string {
  const planId = (raw || "").trim().toLowerCase();
  if (!planId) {
    return "starter";
  }
  return planId;
}

function matchesSignature(expected: Buffer, signature: string, encoding: "hex" | "base64"): boolean {
  const actual = Buffer.from(signature, encoding);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function hmacSha256(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload, "utf8").digest();
}

function parseStripeSignatureHeader(header: string): {
  timestamp?: string;
  v1Signatures: string[];
} {
  const out: { timestamp?: string; v1Signatures: string[] } = {
    v1Signatures: [],
  };
  for (const part of header.split(",")) {
    const [rawKey, rawValue] = part.split("=");
    const key = (rawKey || "").trim();
    const value = (rawValue || "").trim();
    if (!key || !value) {
      continue;
    }
    if (key === "t") {
      out.timestamp = value;
      continue;
    }
    if (key === "v1") {
      out.v1Signatures.push(value);
    }
  }
  return out;
}

function resolveServerIdFromStripeObject(payload: Record<string, unknown>): string | undefined {
  const dataRaw = payload.data;
  const data = dataRaw && typeof dataRaw === "object" && !Array.isArray(dataRaw) ? dataRaw : null;
  const objectRaw = data && typeof (data as Record<string, unknown>).object === "object"
    ? (data as Record<string, unknown>).object
    : null;
  const object =
    objectRaw && typeof objectRaw === "object" && !Array.isArray(objectRaw)
      ? (objectRaw as Record<string, unknown>)
      : null;
  if (!object) {
    return undefined;
  }
  const metadataRaw = object.metadata;
  const metadata =
    metadataRaw && typeof metadataRaw === "object" && !Array.isArray(metadataRaw)
      ? (metadataRaw as Record<string, unknown>)
      : null;
  const serverId = typeof metadata?.server_id === "string" ? metadata.server_id.trim() : "";
  if (serverId) {
    return serverId;
  }
  return undefined;
}

function checkoutSettings(params: { config: FrontdoorConfig; successUrl?: string; cancelUrl?: string }) {
  const provider = params.config.billing.provider;
  if (provider === "none") {
    throw new Error("billing_unconfigured");
  }
  const successUrl =
    (params.successUrl || "").trim() ||
    params.config.billing.checkoutSuccessUrl ||
    `${params.config.baseUrl.replace(/\/+$/, "")}/billing/success`;
  const cancelUrl =
    (params.cancelUrl || "").trim() ||
    params.config.billing.checkoutCancelUrl ||
    `${params.config.baseUrl.replace(/\/+$/, "")}/billing/cancel`;
  return { provider, successUrl, cancelUrl };
}

function checkoutResponse(response: Response, raw: string, operation: "checkout" | "deposit"): CheckoutSessionResult {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    parsed = { raw };
  }
  if (!response.ok) {
    const errorMessage =
      typeof parsed?.error === "object" &&
      parsed.error &&
      typeof (parsed.error as Record<string, unknown>).message === "string"
        ? String((parsed.error as Record<string, unknown>).message)
        : `stripe_${operation}_failed_${response.status}`;
    throw new Error(errorMessage);
  }
  const id = typeof parsed.id === "string" ? parsed.id : "";
  const url = typeof parsed.url === "string" ? parsed.url : "";
  if (!id || !url) {
    throw new Error(`stripe_${operation}_invalid_response`);
  }
  const expiresAtMs =
    typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at)
      ? Math.floor(parsed.expires_at * 1000)
      : undefined;
  return {
    provider: "stripe",
    checkoutUrl: url,
    sessionId: id,
    expiresAtMs,
  };
}

function mockSession(checkoutUrl: string, sessionId: string): CheckoutSessionResult {
  return {
    provider: "mock",
    checkoutUrl,
    sessionId,
    expiresAtMs: Date.now() + 30 * 60 * 1000,
  };
}

const MAX_STRIPE_RESPONSE_BYTES = 1024 * 1024;

async function readStripeResponse(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  // Cleanup must not delay a timeout or replace the original failure.
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  const checkSize = (bytes: number) => {
    if (bytes > MAX_STRIPE_RESPONSE_BYTES) {
      cancel();
      throw new Error("Stripe response exceeds 1 MiB");
    }
  };

  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    signal.throwIfAborted();
    const length = response.headers?.get("content-length");
    if (length && /^\d+$/.test(length)) checkSize(Number(length));
    if (!reader) return "";

    const decoder = new TextDecoder();
    let bytes = 0;
    let raw = "";
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return raw + decoder.decode();
      bytes += value.byteLength;
      checkSize(bytes);
      raw += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
}

function stripeCheckout(config: FrontdoorConfig) {
  const stripeKey = config.billing.stripeSecretKey;
  if (!stripeKey) {
    throw new Error("billing_unconfigured");
  }
  const stripeApiBase = config.billing.stripeApiBaseUrl.replace(/\/+$/, "");
  return async (body: URLSearchParams, email: string | undefined, operation: "checkout" | "deposit") => {
    if (email?.trim()) {
      body.set("customer_email", email.trim());
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let response: Response;
    let raw: string;
    try {
      response = await fetch(`${stripeApiBase}/v1/checkout/sessions`, {
        method: "POST",
        signal: controller.signal,
        redirect: "error",
        headers: {
          authorization: `Bearer ${stripeKey}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      });
      raw = await readStripeResponse(response, controller.signal);
    } catch (cause) {
      const reason = controller.signal.aborted ? "timeout" : "transport";
      throw new Error(`stripe_${operation}_${reason}_indeterminate`, { cause });
    } finally {
      clearTimeout(timer);
    }
    return checkoutResponse(response, raw, operation);
  };
}
export async function createCheckoutSession(params: {
  config: FrontdoorConfig;
  serverId: string;
  planId?: string;
  productId?: string;
  successUrl?: string;
  cancelUrl?: string;
  priceId?: string;
  customerEmail?: string;
}): Promise<CheckoutSessionResult> {
  const { provider, successUrl, cancelUrl } = checkoutSettings(params);
  const planId = normalizePlanId(params.planId);

  if (provider === "mock") {
    const sessionId = `cs_mock_${Math.random().toString(36).slice(2, 12)}`;
    const productParam = params.productId ? `&product_id=${encodeURIComponent(params.productId)}` : "";
    const checkoutUrl = `${params.config.baseUrl.replace(/\/+$/, "")}/billing/mock-checkout?server_id=${encodeURIComponent(
      params.serverId,
    )}&plan_id=${encodeURIComponent(planId)}&session_id=${encodeURIComponent(sessionId)}${productParam}`;
    return mockSession(checkoutUrl, sessionId);
  }

  const submit = stripeCheckout(params.config);
  const priceId =
    (params.priceId || "").trim() ||
    params.config.billing.stripePriceIdsByPlan.get(planId) ||
    "";
  if (!priceId) {
    throw new Error("missing_price_id_for_plan");
  }
  const body = new URLSearchParams();
  body.set("mode", "subscription");
  body.set("success_url", successUrl);
  body.set("cancel_url", cancelUrl);
  body.set("line_items[0][price]", priceId);
  body.set("line_items[0][quantity]", "1");
  body.set("metadata[server_id]", params.serverId);
  body.set("metadata[plan_id]", planId);
  if (params.productId?.trim()) {
    body.set("metadata[product_id]", params.productId.trim());
  }
  return submit(body, params.customerEmail, "checkout");
}

export async function createCreditDepositSession(params: {
  config: FrontdoorConfig;
  accountId: string;
  amountCents: number;
  successUrl?: string;
  cancelUrl?: string;
  customerEmail?: string;
}): Promise<CheckoutSessionResult> {
  const { provider, successUrl, cancelUrl } = checkoutSettings(params);

  if (provider === "mock") {
    const sessionId = `cs_mock_dep_${Math.random().toString(36).slice(2, 12)}`;
    const checkoutUrl = `${params.config.baseUrl.replace(/\/+$/, "")}/billing/mock-checkout?type=credit_deposit&account_id=${encodeURIComponent(
      params.accountId,
    )}&amount_cents=${params.amountCents}&session_id=${encodeURIComponent(sessionId)}`;
    return mockSession(checkoutUrl, sessionId);
  }

  // Stripe one-time payment
  const submit = stripeCheckout(params.config);
  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set("success_url", successUrl);
  body.set("cancel_url", cancelUrl);
  body.set("line_items[0][price_data][currency]", "usd");
  body.set("line_items[0][price_data][unit_amount]", String(params.amountCents));
  body.set("line_items[0][price_data][product_data][name]", "Nexus Credits");
  body.set("line_items[0][price_data][product_data][description]", `$${(params.amountCents / 100).toFixed(2)} credit deposit`);
  body.set("line_items[0][quantity]", "1");
  body.set("metadata[type]", "credit_deposit");
  body.set("metadata[account_id]", params.accountId);
  body.set("metadata[amount_cents]", String(params.amountCents));
  return submit(body, params.customerEmail, "deposit");
}

export function verifyWebhookAndParseEvent(params: {
  config: FrontdoorConfig;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}): BillingWebhookEvent {
  const provider = params.config.billing.provider;
  const secret = params.config.billing.webhookSecret;
  if (!secret || provider === "none") {
    throw new Error("billing_unconfigured");
  }

  function header(name: string): string {
    const value = params.headers[name];
    const first = Array.isArray(value) ? value[0] : value;
    return String(first || "").trim();
  }

  if (provider === "mock") {
    const timestamp = header("x-frontdoor-webhook-timestamp");
    const signature = header("x-frontdoor-webhook-signature");
    if (!timestamp || !signature) {
      throw new Error("invalid_webhook_signature");
    }
    const expected = hmacSha256(secret, `${timestamp}.${params.rawBody}`);
    if (!matchesSignature(expected, signature, "base64")) {
      throw new Error("invalid_webhook_signature");
    }
  } else {
    const { timestamp, v1Signatures } = parseStripeSignatureHeader(header("stripe-signature"));
    if (!timestamp || v1Signatures.length === 0) {
      throw new Error("invalid_webhook_signature");
    }
    const expected = hmacSha256(secret, `${timestamp}.${params.rawBody}`);
    if (!v1Signatures.some((candidate) => matchesSignature(expected, candidate, "hex"))) {
      throw new Error("invalid_webhook_signature");
    }
  }

  const parsed = JSON.parse(params.rawBody) as Record<string, unknown>;
  const eventId = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const eventType = typeof parsed.type === "string" ? parsed.type.trim() : "";
  if (!eventId || !eventType) {
    throw new Error("invalid_webhook_payload");
  }
  return {
    provider: provider === "mock" ? "mock" : "stripe",
    eventId,
    eventType,
    serverId: provider === "mock"
      ? (typeof parsed.server_id === "string" && parsed.server_id.trim()) || undefined
      : resolveServerIdFromStripeObject(parsed),
    payload: parsed,
  };
}
