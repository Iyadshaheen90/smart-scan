-- Subscriptions: the nightly re-check (design: ~/.claude/plans/smart-scan-subscriptions-design.md, "Changes of
-- state": "a nightly job re-checks every row whose period_end or trial_end is within 3 days or already passed").
-- A safety net for a RevenueCat message that never came: once a night pg_cron calls the `billing` Edge Function
-- (pg_net), which asks the database which stores are due and syncs each from RevenueCat, as the webhook does.
-- - The call carries a key made here and kept in Vault (`billing_recheck_key`); the function hands it back to
--   service_billing_due, which refuses a wrong one. Nobody types the key in anywhere.
-- - The function's address is in Vault too (`billing_function_url`), set once per project with
--   `node scripts/billing-recheck-url.js` (dev) / `--prod`. Without it the job does nothing.
-- - Both functions are owned by postgres: they read Vault, and the due list spans every store (row security would
--   hide them). They only list store ids and send one request; each store is then written with
--   service_set_subscription as before. Both are in db-audit's allowed list.

create extension if not exists pg_net;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'billing_recheck_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'billing_recheck_key',
      'The nightly billing re-check: pg_cron sends it to the billing function, which hands it back to service_billing_due.');
  end if;
end $$;

-- The stores to re-check: paid or in a trial, ending within 3 days or already ended (comp, none and expired never).
-- `billing` calls it with the service key and the key the job sent.
create function public.service_billing_due(req jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_service_role();
  if coalesce(req ->> 'key', '') = '' or req ->> 'key' is distinct from
     (select s.decrypted_secret from vault.decrypted_secrets s where s.name = 'billing_recheck_key') then
    perform app.fail('forbidden', 'Wrong key.');
  end if;
  return coalesce((select jsonb_agg(store_id order by store_id) from app.store_subscriptions
    where status in ('trialing', 'active', 'billing_issue')
      and least(coalesce(trial_end, 'infinity'), coalesce(period_end, 'infinity')) <= now() + interval '3 days'), '[]');
end $$;

-- The job's entry: one request to `billing`. Returns pg_net's request id, or null when the address isn't set.
create function app.run_billing_recheck() returns bigint
language plpgsql set search_path = '' as $$
declare url text; k text;
begin
  select s.decrypted_secret into url from vault.decrypted_secrets s where s.name = 'billing_function_url';
  if url is null then raise notice 'billing re-check: no billing_function_url in Vault'; return null; end if;
  select s.decrypted_secret into k from vault.decrypted_secrets s where s.name = 'billing_recheck_key';
  return net.http_post(url := url, body := '{"action": "recheck"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-billing-recheck', k),
    timeout_milliseconds := 120000);
end $$;

revoke execute on function public.service_billing_due(jsonb), app.run_billing_recheck() from public, anon, authenticated;
grant execute on function public.service_billing_due(jsonb) to service_role;

-- Every night at 11:17 UTC (3:17 AM Pacific in winter, 4:17 in summer): after every store's day is closed.
select cron.schedule('smart-scan-billing-recheck', '17 11 * * *', 'select app.run_billing_recheck()');
