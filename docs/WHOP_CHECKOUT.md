# Whop checkout

New launch payments go to Whop's hosted checkout. Stripe stays installed: its webhook still marks
existing Stripe payments, and `CHECKOUT_PROVIDER=stripe` sends a new checkout back to Stripe.

The redirect back from Whop is not proof of payment. Only the signed webhook moves a launch to
`PREPARATION`.

## Flow

1. **Pay** on the launch page calls `POST /api/v1/launches/:id/checkout`.
2. With Whop selected, `startCheckout` creates a checkout configuration
   (`POST /checkout_configurations`) for the launch's plan. Metadata includes `launch_id`,
   `organization_id`, `order_id` and `launch_type`. The browser goes to `purchase_url`.
3. Whop sends the founder to
   `/dashboard/launches/:id/checkout/success?order_id=<order id>`. That page only displays the order.
4. Whop calls `POST /api/v1/billing/whop/webhook`. The raw body is verified (Standard Webhooks,
   HMAC-SHA256 over `webhook-id.webhook-timestamp.body`, keyed with the whole `ws_` secret).
   Timestamps more than 5 minutes off, and bad signatures, get **400**. Duplicate `webhook-id`s
   get **200** and stop. `payment.succeeded` records the payment and unlocks the launch.
   `refund.created` (full, or a legacy refund with no payment total) marks the payment refunded.
   `dispute.created` and `dispute.updated` (unless the dispute was won) mark it failed. The launch
   stage is left for an operator, the same way a Stripe refund is. Processing errors return **500**
   so Whop retries.

## Environment variables

Set these on the server (Vercel). Do not commit values.

| Name | Required | Notes |
| --- | --- | --- |
| `CHECKOUT_PROVIDER` | no | `whop` (default) or `stripe`. `stripe` keeps new checkouts on Stripe. |
| `WHOP_API_KEY` | yes for Whop | Server only. Without it, Whop billing is the mock and checkout is disabled. |
| `WHOP_ENVIRONMENT` | yes | `sandbox` (`https://sandbox-api.whop.com/api/v1`) or `production` (`https://api.whop.com/api/v1`). |
| `WHOP_ACCOUNT_ID` | yes | Account id, `biz_...`. |
| `WHOP_PLAN_FOUNDER_DEMO` | yes | Plan id for Founder Demo, $499 one-time. |
| `WHOP_PLAN_COHOSTED` | yes | Plan id for Co-Hosted Launch Show, $799 one-time. |
| `WHOP_WEBHOOK_SECRET` | yes | `ws_...` signing secret. The whole value, prefix included. |
| `STRIPE_SECRET_KEY` | for Stripe | Leave in place. Existing Stripe payments still verify. |
| `STRIPE_WEBHOOK_SECRET` | for Stripe | Leave in place. |

Every Whop API call sends `Api-Version-Date: 2026-12-09-3`.

## Webhook

Production URL:

`https://appdemo.live/api/v1/billing/whop/webhook`

Subscribe to `payment.succeeded`, `refund.created`, `dispute.created` and `dispute.updated`.
Sandbox and production each need their own endpoint and secret. Whop will not deliver to localhost;
use a tunnel and register that URL while developing.
