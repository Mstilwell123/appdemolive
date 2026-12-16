drop table if exists public.whop_webhook_events;
alter table public.launch_payments drop constraint if exists launch_payments_provider_check;
delete from public.launch_payments where provider = 'whop';
alter table public.launch_payments add constraint launch_payments_provider_check check (provider = 'stripe');
