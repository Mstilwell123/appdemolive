-- Whop checkout sits beside Stripe. Succeeded payments from either provider unlock a launch.
alter table public.launch_payments drop constraint launch_payments_provider_check;
alter table public.launch_payments add constraint launch_payments_provider_check check (provider in ('stripe', 'whop'));

-- Dedupe Whop webhook deliveries. webhook-id is the Standard Webhooks id (msg_...), not a secret.
create table public.whop_webhook_events (
  webhook_id text primary key,
  event_type text not null,
  received_at timestamptz not null default now()
);
