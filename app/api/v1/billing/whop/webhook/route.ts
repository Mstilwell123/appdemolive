import { NextResponse } from "next/server";
import { AppError } from "@/domain/errors";
import { claimWhopWebhook, handleBillingEvent, releaseWhopWebhook } from "@/services/billing";
import { getWhopBilling } from "@/services/providers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Whop webhook. The raw body is verified (Standard Webhooks, ws_ secret) before anything is written.
 * Deliveries are deduped on webhook-id. A 2xx is returned after the idempotent write; 5xx asks Whop to retry.
 */
export async function POST(request: Request) {
  const billing = getWhopBilling();
  if (billing.name !== "whop-sandbox" && billing.name !== "whop-production") {
    return NextResponse.json({ error: "PROVIDER_UNAVAILABLE" }, { status: 503 });
  }
  const raw = await request.text();
  const webhookId = request.headers.get("webhook-id");
  let claimed = false;
  try {
    const event = await billing.verifyWebhook(raw, request.headers.get("webhook-signature"), {
      webhookId,
      timestamp: request.headers.get("webhook-timestamp"),
    });
    if (!webhookId) throw new AppError("UNAUTHORIZED", "Missing Whop signature");
    const claim = await claimWhopWebhook(webhookId, event.type);
    if (claim === "duplicate") return NextResponse.json({ received: true, outcome: "duplicate" });
    claimed = true;
    const result = await handleBillingEvent(event);
    return NextResponse.json({ received: true, outcome: result.outcome });
  } catch (e) {
    if (claimed && webhookId) {
      try { await releaseWhopWebhook(webhookId); } catch { /* the 5xx retry is the recovery path */ }
    }
    if (e instanceof AppError && e.code === "UNAUTHORIZED") return NextResponse.json({ error: "INVALID_SIGNATURE" }, { status: 400 });
    console.error(JSON.stringify({ level: "error", msg: "whop_webhook_failed", error: (e as Error).message }));
    return NextResponse.json({ error: "PROCESSING_FAILED" }, { status: 500 });
  }
}
