import { createHmac } from "node:crypto";
import { describe, expect, it, beforeAll } from "vitest";
import { vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";

vi.mock("server-only", () => ({}));

import { isLaunchPaid } from "@/integrations/billing/paid";
import { createWhopBillingService, normalizeWhopEvent, verifyWhopSignature, WHOP_API_VERSION_DATE } from "@/integrations/billing/whop";
import { bootDb, createUser, seedAppAndLaunch, walk } from "./db";

/** Public test vector from https://docs.whop.com/developer/guides/webhooks */
const DOC_SECRET = "ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const DOC_ID = "msg_bQPHmO2eBnHYtWWuxAN9K3Xd";
const DOC_TIMESTAMP = "1786381404";
const DOC_BODY = '{"id":"msg_bQPHmO2eBnHYtWWuxAN9K3Xd","type":"payment.succeeded","api_version":"v1"}';
const DOC_SIGNATURE = "v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=";
const DOC_NOW = Number(DOC_TIMESTAMP) * 1000;

const SECRET = "ws_unit_test_secret";

function sign(rawBody: string, id: string, timestamp: string, secret = SECRET) {
  const mac = createHmac("sha256", Buffer.from(secret, "utf8")).update(`${id}.${timestamp}.${rawBody}`, "utf8").digest("base64");
  return `v1,${mac}`;
}

const paidPayment = {
  id: "msg_paid",
  type: "payment.succeeded",
  api_version: "v1",
  data: {
    id: "pay_123",
    status: "paid",
    currency: "usd",
    checkout_configuration_id: "ch_123",
    metadata: { launch_id: "launch-1", organization_id: "org-1", order_id: "6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41", launch_type: "founder_demo" },
    total: { amount: "499.00", currency: "usd", decimals: 2, display_decimals: 2 },
  },
};

describe("Whop signature", () => {
  it("accepts the documented Standard Webhooks vector when the timestamp is current", () => {
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: DOC_SIGNATURE }, DOC_SECRET, DOC_NOW)).not.toThrow();
  });

  it("rejects a bad signature, a tampered body, a missing header, and a timestamp more than 5 minutes off", () => {
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, DOC_SECRET, DOC_NOW)).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
    expect(() => verifyWhopSignature(DOC_BODY.replace("v1", "v2"), { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: DOC_SIGNATURE }, DOC_SECRET, DOC_NOW)).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: null }, DOC_SECRET, DOC_NOW)).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
    expect(() => verifyWhopSignature(DOC_BODY, { id: null, timestamp: DOC_TIMESTAMP, signature: DOC_SIGNATURE }, DOC_SECRET, DOC_NOW)).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: DOC_SIGNATURE }, DOC_SECRET, DOC_NOW + 301_000)).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: DOC_SIGNATURE }, DOC_SECRET, DOC_NOW - 301_000)).toThrowError(expect.objectContaining({ code: "UNAUTHORIZED" }));
  });

  it("accepts a signature at the 5 minute boundary and a header with an extra version", () => {
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: DOC_SIGNATURE }, DOC_SECRET, DOC_NOW + 300_000)).not.toThrow();
    const extra = `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${DOC_SIGNATURE}`;
    expect(() => verifyWhopSignature(DOC_BODY, { id: DOC_ID, timestamp: DOC_TIMESTAMP, signature: extra }, DOC_SECRET, DOC_NOW)).not.toThrow();
  });

  it("verifies the raw body on the billing service and refuses a missing secret", async () => {
    const now = Date.now();
    const timestamp = String(Math.floor(now / 1000));
    const body = JSON.stringify(paidPayment);
    const billing = createWhopBillingService({
      apiKey: "apik_unit",
      environment: "sandbox",
      accountId: "biz_unit",
      plans: { founder_demo: "plan_founder", cohosted_launch: "plan_cohosted" },
      webhookSecret: SECRET,
    });
    await expect(billing.verifyWebhook(body, sign(body, "msg_paid", timestamp), { webhookId: "msg_paid", timestamp, now })).resolves.toMatchObject({
      type: "payment.succeeded",
      launchId: "launch-1",
      amount: 49900,
      provider: "whop",
    });
    await expect(billing.verifyWebhook(body, sign(body, "msg_paid", timestamp, "ws_wrong"), { webhookId: "msg_paid", timestamp, now })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(createWhopBillingService({
      apiKey: "apik_unit",
      environment: "sandbox",
      accountId: "biz_unit",
      plans: {},
      webhookSecret: null,
    }).verifyWebhook(body, sign(body, "msg_paid", timestamp), { webhookId: "msg_paid", timestamp, now })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });
});

describe("Whop paid-status mapping", () => {
  it("maps payment.succeeded to a paid launch event in minor units", () => {
    expect(normalizeWhopEvent(paidPayment)).toEqual({
      type: "payment.succeeded",
      eventId: "msg_paid",
      sessionId: "ch_123",
      orderId: "6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41",
      launchId: "launch-1",
      organizationId: "org-1",
      providerPaymentId: "pay_123",
      amount: 49900,
      currency: "usd",
      provider: "whop",
    });
    const cohosted = structuredClone(paidPayment);
    cohosted.data.total = { amount: "799.00", currency: "usd", decimals: 2, display_decimals: 2 };
    expect(normalizeWhopEvent(cohosted)).toMatchObject({ amount: 79900, currency: "usd", provider: "whop" });
  });

  it("ignores unpaid, incomplete, and unrelated events", () => {
    expect(normalizeWhopEvent({ ...paidPayment, data: { ...paidPayment.data, status: "draft" } }).type).toBe("ignored");
    expect(normalizeWhopEvent({ ...paidPayment, data: { ...paidPayment.data, metadata: {} } }).type).toBe("ignored");
    expect(normalizeWhopEvent({ ...paidPayment, data: { ...paidPayment.data, total: null } }).type).toBe("ignored");
    expect(normalizeWhopEvent({ id: "msg_x", type: "membership.activated", data: {} }).type).toBe("ignored");
  });

  it("maps a full refund and a dispute onto the same outcomes the Stripe handler records", () => {
    expect(normalizeWhopEvent({
      id: "msg_ref",
      type: "refund.created",
      data: { id: "rf_1", amount: 499, currency: "usd", status: "succeeded", payment: { id: "pay_123", total: 499, currency: "usd" } },
    })).toEqual({ type: "payment.refunded", eventId: "msg_ref", providerPaymentId: "pay_123" });
    expect(normalizeWhopEvent({
      id: "msg_partial",
      type: "refund.created",
      data: { id: "rf_2", amount: 10, currency: "usd", status: "succeeded", payment: { id: "pay_123", total: 499, currency: "usd" } },
    }).type).toBe("ignored");
    expect(normalizeWhopEvent({
      id: "msg_legacy",
      type: "refund.created",
      data: { id: "rf_3", amount: 50, currency: "usd", status: "succeeded", payment: { id: "pay_123", total: null, currency: "usd" } },
    })).toEqual({ type: "payment.refunded", eventId: "msg_legacy", providerPaymentId: "pay_123" });
    expect(normalizeWhopEvent({
      id: "msg_d",
      type: "dispute.created",
      data: { id: "dspt_1", status: "needs_response", payment: { id: "pay_123" } },
    })).toEqual({ type: "payment.disputed", eventId: "msg_d", providerPaymentId: "pay_123" });
    expect(normalizeWhopEvent({
      id: "msg_lost",
      type: "dispute.updated",
      data: { id: "dspt_1", status: "lost", payment: { id: "pay_123" } },
    })).toEqual({ type: "payment.disputed", eventId: "msg_lost", providerPaymentId: "pay_123" });
    expect(normalizeWhopEvent({
      id: "msg_won",
      type: "dispute.updated",
      data: { id: "dspt_1", status: "won", payment: { id: "pay_123" } },
    }).type).toBe("ignored");
  });

  it("counts a launch paid when Stripe or Whop has a succeeded payment", () => {
    expect(isLaunchPaid([{ provider: "stripe", status: "succeeded" }])).toBe(true);
    expect(isLaunchPaid([{ provider: "whop", status: "succeeded" }])).toBe(true);
    expect(isLaunchPaid([
      { provider: "stripe", status: "refunded" },
      { provider: "whop", status: "succeeded" },
    ])).toBe(true);
    expect(isLaunchPaid([
      { provider: "stripe", status: "refunded" },
      { provider: "whop", status: "failed" },
    ])).toBe(false);
    expect(isLaunchPaid([])).toBe(false);
    expect(isLaunchPaid([{ provider: "other", status: "succeeded" }])).toBe(false);
  });
});

describe("Whop checkout configuration", () => {
  it("posts the launch id in metadata and returns purchase_url", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      id: "ch_created",
      purchase_url: "https://sandbox.whop.com/checkout/ch_created/",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const billing = createWhopBillingService({
      apiKey: "apik_unit",
      environment: "sandbox",
      accountId: "biz_unit",
      plans: { founder_demo: "plan_founder", cohosted_launch: "plan_cohosted" },
      webhookSecret: SECRET,
      fetchImpl,
    });
    const result = await billing.createLaunchCheckout({
      orderId: "6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41",
      organizationId: "org-1",
      launchId: "launch-1",
      launchType: "founder_demo",
      amount: 49900,
      currency: "usd",
      productName: "AppDemo.live Founder Demo: Sample",
      customerEmail: "founder@example.com",
      successUrl: "https://appdemo.live/dashboard/launches/launch-1/checkout/success?order_id=6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41",
      cancelUrl: "https://appdemo.live/dashboard/launches/launch-1/checkout/cancel",
    });
    expect(result).toEqual({ checkoutUrl: "https://sandbox.whop.com/checkout/ch_created/", providerSessionId: "ch_created" });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://sandbox-api.whop.com/api/v1/checkout_configurations");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer apik_unit");
    expect(headers["Api-Version-Date"]).toBe(WHOP_API_VERSION_DATE);
    expect(WHOP_API_VERSION_DATE).toBe("2026-12-09-3");
    expect(headers["Idempotency-Key"]).toBe("launch-checkout:6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41");
    expect(JSON.parse(String(init.body))).toEqual({
      account_id: "biz_unit",
      variant_id: "plan_founder",
      mode: "payment",
      metadata: {
        launch_id: "launch-1",
        organization_id: "org-1",
        order_id: "6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41",
        launch_type: "founder_demo",
      },
      redirect_url: "https://appdemo.live/dashboard/launches/launch-1/checkout/success?order_id=6b9f1c2e-4a7d-4e3b-9c1a-2f8e5d7c0b41",
    });
  });

  it("uses the production API host and the co-hosted plan", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      id: "ch_prod",
      purchase_url: "https://whop.com/checkout/ch_prod/",
    }), { status: 200 }));
    const billing = createWhopBillingService({
      apiKey: "apik_unit",
      environment: "production",
      accountId: "biz_unit",
      plans: { founder_demo: "plan_founder", cohosted_launch: "plan_cohosted" },
      webhookSecret: null,
      fetchImpl,
    });
    await billing.createLaunchCheckout({
      orderId: "order-2",
      organizationId: "org-1",
      launchId: "launch-2",
      launchType: "cohosted_launch",
      amount: 79900,
      currency: "usd",
      productName: "Co-Hosted",
      successUrl: "https://appdemo.live/ok",
      cancelUrl: "https://appdemo.live/cancel",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.whop.com/api/v1/checkout_configurations");
    expect(JSON.parse(String(init.body)).variant_id).toBe("plan_cohosted");
    expect(billing.name).toBe("whop-production");
  });
});

describe("Whop payments in the database", () => {
  let db: PGlite;
  let alice: { userId: string; orgId: string };

  beforeAll(async () => {
    db = await bootDb();
    alice = await createUser(db, "whop-alice@example.com", "Whop Co");
  });

  const toQualified: Array<[string, string, string]> = [
    ["DRAFT", "INTAKE_IN_PROGRESS", "founder"],
    ["INTAKE_IN_PROGRESS", "SUBMITTED", "founder"],
    ["SUBMITTED", "QUALIFICATION_REVIEW", "system"],
    ["QUALIFICATION_REVIEW", "QUALIFIED", "operator"],
  ];

  it("accepts a succeeded Whop payment and still accepts Stripe", async () => {
    const { launchId } = await seedAppAndLaunch(db, alice.orgId, alice.userId, "whop-paid");
    await walk(db, launchId, toQualified);
    await db.query("update public.launches set launch_type = 'founder_demo' where id = $1", [launchId]);
    await walk(db, launchId, [["QUALIFIED", "LAUNCH_TYPE_SELECTED", "founder"]]);
    await db.query(
      "insert into public.launch_payments (organization_id, launch_id, provider, provider_payment_id, amount, currency, status) values ($1, $2, 'whop', 'pay_whop_1', 49900, 'usd', 'succeeded')",
      [alice.orgId, launchId],
    );
    await walk(db, launchId, [["LAUNCH_TYPE_SELECTED", "PREPARATION", "system"]]);
    const status = await db.query<{ status: string }>("select status from public.launches where id = $1", [launchId]);
    expect(status.rows[0].status).toBe("PREPARATION");

    const { launchId: stripeLaunch } = await seedAppAndLaunch(db, alice.orgId, alice.userId, "stripe-still-paid");
    await walk(db, stripeLaunch, toQualified);
    await db.query("update public.launches set launch_type = 'founder_demo' where id = $1", [stripeLaunch]);
    await walk(db, stripeLaunch, [["QUALIFIED", "LAUNCH_TYPE_SELECTED", "founder"]]);
    await db.query(
      "insert into public.launch_payments (organization_id, launch_id, provider, provider_payment_id, amount, currency, status) values ($1, $2, 'stripe', 'pi_still_1', 49900, 'usd', 'succeeded')",
      [alice.orgId, stripeLaunch],
    );
    await walk(db, stripeLaunch, [["LAUNCH_TYPE_SELECTED", "PREPARATION", "system"]]);
  });

  it("dedupes webhook ids", async () => {
    await db.query("insert into public.whop_webhook_events (webhook_id, event_type) values ('msg_once', 'payment.succeeded')");
    await expect(db.query("insert into public.whop_webhook_events (webhook_id, event_type) values ('msg_once', 'payment.succeeded')")).rejects.toThrow();
  });
});
