import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "@/domain/errors";
import { DEFAULT_LAUNCH_PRICES } from "./mock";
import type { BillingEvent, BillingService } from "./types";
import type { LaunchType } from "@/types/launch";

/** Pinned Whop API version. Every request sends this as Api-Version-Date. */
export const WHOP_API_VERSION_DATE = "2026-12-09-3";

const API_BASE = {
  sandbox: "https://sandbox-api.whop.com/api/v1",
  production: "https://api.whop.com/api/v1",
} as const;

const TOLERANCE_SECONDS = 5 * 60;

export interface WhopBillingConfig {
  apiKey: string;
  environment: "sandbox" | "production";
  accountId: string;
  plans: { founder_demo?: string; cohosted_launch?: string };
  webhookSecret: string | null;
  fetchImpl?: typeof fetch;
}

/**
 * Whop hosted checkout. Creates a checkout configuration per order (metadata carries the launch)
 * and treats only the signed webhook as proof of payment.
 */
export function createWhopBillingService(config: WhopBillingConfig): BillingService {
  const fetchImpl = config.fetchImpl ?? fetch;
  const base = API_BASE[config.environment];

  return {
    name: config.environment === "production" ? "whop-production" : "whop-sandbox",

    async getLaunchPrices() {
      return DEFAULT_LAUNCH_PRICES;
    },

    async createLaunchCheckout(input) {
      const variantId = config.plans[input.launchType as LaunchType];
      if (!variantId) throw new AppError("PROVIDER_UNAVAILABLE", "Whop plan is not configured for this launch");
      if (!config.accountId) throw new AppError("PROVIDER_UNAVAILABLE", "Whop account is not configured");
      const metadata = {
        launch_id: input.launchId,
        organization_id: input.organizationId,
        order_id: input.orderId,
        launch_type: input.launchType,
      };
      let response: Response;
      try {
        response = await fetchImpl(`${base}/checkout_configurations`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
            "Api-Version-Date": WHOP_API_VERSION_DATE,
            "Idempotency-Key": `launch-checkout:${input.orderId}`,
          },
          body: JSON.stringify({
            account_id: config.accountId,
            variant_id: variantId,
            mode: "payment",
            metadata,
            redirect_url: input.successUrl,
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        console.error(JSON.stringify({ level: "error", msg: "whop_checkout_failed", launchId: input.launchId, error: (e as Error).message }));
        throw new AppError("PROVIDER_UNAVAILABLE", "We couldn't open checkout. Please try again in a minute.");
      }
      if (!response.ok) {
        console.error(JSON.stringify({ level: "error", msg: "whop_checkout_failed", launchId: input.launchId, status: response.status }));
        throw new AppError("PROVIDER_UNAVAILABLE", "We couldn't open checkout. Please try again in a minute.");
      }
      const body = (await response.json().catch(() => null)) as { id?: unknown; purchase_url?: unknown } | null;
      if (!body || typeof body.id !== "string" || typeof body.purchase_url !== "string" || !body.purchase_url.startsWith("https://")) {
        throw new AppError("PROVIDER_UNAVAILABLE", "Whop returned no checkout URL");
      }
      return { checkoutUrl: body.purchase_url, providerSessionId: body.id };
    },

    async verifyWebhook(rawBody, signature, context) {
      if (!config.webhookSecret) throw new AppError("PROVIDER_UNAVAILABLE", "Whop webhook secret is not configured");
      verifyWhopSignature(rawBody, {
        id: context?.webhookId ?? null,
        timestamp: context?.timestamp ?? null,
        signature,
      }, config.webhookSecret, context?.now);
      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        throw new AppError("UNAUTHORIZED", "Invalid Whop payload");
      }
      return normalizeWhopEvent(payload);
    },
  };
}

/**
 * Standard Webhooks (Whop): HMAC-SHA256 over `{webhook-id}.{webhook-timestamp}.{raw body}`,
 * keyed with the UTF-8 bytes of the whole `ws_` secret (not base64-decoded). The signature
 * header is `v1,<base64>`. Rejects timestamps more than 5 minutes from now.
 */
export function verifyWhopSignature(
  rawBody: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  secret: string,
  nowMs: number = Date.now(),
): void {
  if (!headers.id || !headers.timestamp || !headers.signature) throw new AppError("UNAUTHORIZED", "Missing Whop signature");
  if (!/^\d+$/.test(headers.timestamp)) throw new AppError("UNAUTHORIZED", "Invalid Whop timestamp");
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - Number(headers.timestamp)) > TOLERANCE_SECONDS) {
    throw new AppError("UNAUTHORIZED", "Whop webhook timestamp is outside the 5 minute window");
  }
  const expected = createHmac("sha256", Buffer.from(secret, "utf8")).update(`${headers.id}.${headers.timestamp}.${rawBody}`, "utf8").digest();
  const parts = headers.signature.split(" ");
  let ok = false;
  for (const part of parts) {
    const comma = part.indexOf(",");
    if (comma <= 0) continue;
    const version = part.slice(0, comma);
    const value = part.slice(comma + 1);
    if (version !== "v1" || !value) continue;
    const got = Buffer.from(value, "base64");
    if (got.length !== expected.length) continue;
    ok = timingSafeEqual(got, expected) || ok;
  }
  if (!ok) throw new AppError("UNAUTHORIZED", "Invalid Whop signature");
}

/** Maps a verified Whop webhook body to the app's billing event. Exported for tests. */
export function normalizeWhopEvent(payload: unknown): BillingEvent {
  if (!isRecord(payload) || typeof payload.id !== "string" || typeof payload.type !== "string") {
    return { type: "ignored", eventId: "unknown", reason: "unrecognized payload" };
  }
  const eventId = payload.id;
  const data = isRecord(payload.data) ? payload.data : {};
  switch (payload.type) {
    case "payment.succeeded":
      return normalizePaymentSucceeded(eventId, data);
    case "refund.created":
      return normalizeRefund(eventId, data);
    case "dispute.created":
    case "dispute.updated":
      return normalizeDispute(eventId, payload.type, data);
    default:
      return { type: "ignored", eventId, reason: `unhandled ${payload.type}` };
  }
}

function normalizePaymentSucceeded(eventId: string, data: Record<string, unknown>): BillingEvent {
  if (data.status !== "paid") return { type: "ignored", eventId, reason: `payment status ${String(data.status)}` };
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  const launchId = stringValue(metadata.launch_id);
  const organizationId = stringValue(metadata.organization_id);
  const paymentId = stringValue(data.id);
  const money = moneyToMinor(data.total);
  if (!launchId || !organizationId || !paymentId || !money) {
    return { type: "ignored", eventId, reason: "missing launch metadata" };
  }
  return {
    type: "payment.succeeded",
    eventId,
    sessionId: stringValue(data.checkout_configuration_id) ?? "",
    orderId: stringValue(metadata.order_id),
    launchId,
    organizationId,
    providerPaymentId: paymentId,
    amount: money.amount,
    currency: money.currency,
    provider: "whop",
  };
}

function normalizeRefund(eventId: string, data: Record<string, unknown>): BillingEvent {
  if (data.status && data.status !== "succeeded") return { type: "ignored", eventId, reason: `refund status ${String(data.status)}` };
  const payment = isRecord(data.payment) ? data.payment : null;
  const paymentId = payment ? stringValue(payment.id) : null;
  if (!payment || !paymentId) return { type: "ignored", eventId, reason: "refund without a payment" };
  if (!coversFullPayment(data.amount, data.currency, payment)) {
    return { type: "ignored", eventId, reason: "partial refund" };
  }
  return { type: "payment.refunded", eventId, providerPaymentId: paymentId };
}

function normalizeDispute(eventId: string, type: string, data: Record<string, unknown>): BillingEvent {
  if (type === "dispute.updated" && data.status === "won") return { type: "ignored", eventId, reason: "dispute won" };
  const payment = isRecord(data.payment) ? data.payment : null;
  const paymentId = payment ? stringValue(payment.id) : null;
  if (!paymentId) return { type: "ignored", eventId, reason: "dispute without a payment" };
  return { type: "payment.disputed", eventId, providerPaymentId: paymentId };
}

/**
 * A numeric refund amount is in major units (Whop's legacy refund payload). When the nested
 * payment total is null, the event does not say whether the refund is partial, so a succeeded
 * refund.created is treated as a full reversal — the same outcome as Stripe's charge.refunded.
 */
function coversFullPayment(amount: unknown, currency: unknown, payment: Record<string, unknown>): boolean {
  if (payment.total == null) return true;
  const refunded = toMinor(amount, currency);
  const total = toMinor(payment.total, payment.currency ?? currency);
  if (refunded == null || total == null) return true;
  return refunded >= total;
}

function toMinor(value: unknown, currency: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const code = stringValue(currency)?.toLowerCase() ?? "usd";
    return decimalStringToMinor(String(value), code === "usd" ? 2 : 2);
  }
  return moneyToMinor(value)?.amount ?? null;
}

function moneyToMinor(value: unknown): { amount: number; currency: string } | null {
  if (!isRecord(value) || typeof value.amount !== "string") return null;
  const currency = stringValue(value.currency)?.toLowerCase();
  if (!currency || !/^[a-z]{3}$/.test(currency)) return null;
  const decimals = typeof value.decimals === "number" && value.decimals >= 0 && value.decimals <= 8 ? value.decimals : 2;
  try {
    return { amount: decimalStringToMinor(value.amount, decimals), currency };
  } catch {
    return null;
  }
}

function decimalStringToMinor(amount: string, decimals: number): number {
  if (!/^-?\d+(\.\d+)?$/.test(amount)) throw new Error("bad amount");
  const negative = amount.startsWith("-");
  const [whole, frac = ""] = amount.replace("-", "").split(".");
  const fracFixed = (frac + "0".repeat(decimals)).slice(0, decimals);
  const minor = Number(whole) * 10 ** decimals + Number(fracFixed || "0");
  if (!Number.isSafeInteger(minor)) throw new Error("amount overflow");
  return negative ? -minor : minor;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
