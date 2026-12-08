-- The nightly billing re-check (migration 20261208000040): service_billing_due lists only paid / trial stores ending
-- within 3 days or already ended (never comp, none, expired, or one ending later), refuses a wrong or missing key and
-- anyone without the service key; run_billing_recheck queues one request to billing with the key when the address
-- is set (rolled back, so nothing is sent). Everything is rolled back at the end.
-- Run: node test/db/run.js billing_recheck
begin;

insert into app.stores (id, name) values
  ('00000000-0000-4000-8000-0000000000c1', 'Due Trial'), ('00000000-0000-4000-8000-0000000000c2', 'Due Ended'),
  ('00000000-0000-4000-8000-0000000000c3', 'Due Issue'), ('00000000-0000-4000-8000-0000000000c4', 'Due Renews'),
  ('00000000-0000-4000-8000-0000000000c5', 'Later'), ('00000000-0000-4000-8000-0000000000c6', 'Expired'),
  ('00000000-0000-4000-8000-0000000000c7', 'Comp'), ('00000000-0000-4000-8000-0000000000c8', 'None'),
  ('00000000-0000-4000-8000-0000000000c9', 'No End');
select set_config('test.key', s.decrypted_secret, true) from vault.decrypted_secrets s where s.name = 'billing_recheck_key';

set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';
do $$
declare d jsonb; mine jsonb; h text;
begin
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c1', jsonb_build_object('status', 'trialing', 'plan', 'pro', 'source', 'stripe',
    'trialEnd', now() + interval '2 days', 'periodEnd', now() + interval '2 days'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c2', jsonb_build_object('status', 'active', 'plan', 'basic', 'source', 'stripe',
    'periodEnd', now() - interval '1 day'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c3', jsonb_build_object('status', 'billing_issue', 'plan', 'pro', 'source', 'stripe',
    'periodEnd', now() + interval '1 day'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c4', jsonb_build_object('status', 'active', 'plan', 'pro', 'source', 'stripe',
    'willRenew', true, 'periodEnd', now() + interval '71 hours'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c5', jsonb_build_object('status', 'active', 'plan', 'pro', 'source', 'stripe',
    'willRenew', true, 'periodEnd', now() + interval '10 days'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c6', jsonb_build_object('status', 'expired', 'plan', 'pro', 'source', 'stripe',
    'periodEnd', now() - interval '5 days'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c7', jsonb_build_object('status', 'comp', 'source', 'comp'));
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c8', '{"status": "none"}');
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000c9', '{"status": "active", "plan": "pro", "source": "stripe"}');

  d := public.service_billing_due(jsonb_build_object('key', current_setting('test.key')));
  select coalesce(jsonb_agg(x order by x), '[]') into mine from jsonb_array_elements_text(d) x where x like '00000000-0000-4000-8000-0000000000c_';
  assert mine = '["00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2", "00000000-0000-4000-8000-0000000000c3", "00000000-0000-4000-8000-0000000000c4"]'::jsonb,
    'due: ' || mine::text;

  begin
    perform public.service_billing_due('{"key": "wrong"}');
    assert false, 'a wrong key got the list';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'forbidden', h;
  end;
  begin
    perform public.service_billing_due('{}');
    assert false, 'no key got the list';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'forbidden', h;
  end;
end $$;
reset role;

-- Signed in, or not at all: can't call either.
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}';
do $$
begin
  begin
    perform public.service_billing_due(jsonb_build_object('key', current_setting('test.key')));
    assert false, 'someone signed in got the list';
  exception when insufficient_privilege then null;
  end;
  begin
    perform app.run_billing_recheck();
    assert false, 'someone signed in ran the job';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- The job (as postgres, like pg_cron): one queued request with the key, or nothing without the address.
do $$
declare rid bigint; n int;
begin
  assert exists (select 1 from cron.job where jobname = 'smart-scan-billing-recheck' and schedule = '17 11 * * *'), 'no nightly job';
  rid := app.run_billing_recheck();
  if exists (select 1 from vault.secrets where name = 'billing_function_url') then
    select count(*) into n from net.http_request_queue q where q.id = rid
      and q.method = 'POST' and q.url like 'https://%.supabase.co/functions/v1/billing'
      and q.headers ->> 'x-billing-recheck' = current_setting('test.key');
    assert n = 1, 'queued: ' || n;
  else
    assert rid is null, 'sent with no address';
  end if;
end $$;

select 'billing_recheck: due list (trial, ended, billing problem, renewing within 3 days; never later, expired, comp, none, no end), key refused, service only, nightly job queues one request' as result;
rollback;
