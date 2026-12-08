-- Subscriptions step 3 (migration 20261204000038): billing_check (owner only) and the free trial once per retailer
-- number (no number: none; held 30 minutes for the store that opened checkout; another store with the same number
-- refused meanwhile and for good once the trial started, even after the first store is deleted; a store that had a
-- plan gets none again); service_set_subscription from RevenueCat never touches a comp store, turns "none" into
-- "expired" after a plan, keeps the first billing problem's time; RevenueCat messages kept once; nobody signed in can
-- read the messages or the trial claims. Everything is rolled back at the end.
-- Run: node test/db/run.js billing
begin;

-- Claims last forever, so a sandbox purchase on dev with one of these numbers would make the test fail: start clean
-- (inside this transaction only).
delete from app.trial_claims where fingerprint in (select encode(extensions.hmac(n, s.decrypted_secret, 'sha256'), 'hex')
  from vault.decrypted_secrets s, unnest(array['123456', '654321']) n where s.name = 'trial_claims_key');

insert into auth.users (id, email, aud, role) values
  ('00000000-0000-4000-8000-0000000000b1', 'bill-a@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000b2', 'bill-b@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000b3', 'bill-emp@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000b4', 'bill-d@test.invalid', 'authenticated', 'authenticated');
insert into app.stores (id, name) values
  ('00000000-0000-4000-8000-0000000000ba', 'Bill A'), ('00000000-0000-4000-8000-0000000000bb', 'Bill B'),
  ('00000000-0000-4000-8000-0000000000bc', 'Bill Comp'), ('00000000-0000-4000-8000-0000000000bd', 'Bill D');
insert into app.store_members (store_id, user_id, username, role, permissions, active, email) values
  ('00000000-0000-4000-8000-0000000000ba', '00000000-0000-4000-8000-0000000000b1', 'boss', 'owner', '{}', true, 'bill-a@test.invalid'),
  ('00000000-0000-4000-8000-0000000000ba', '00000000-0000-4000-8000-0000000000b3', 'ann', 'employee', '{}', true, 'bill-emp@test.invalid'),
  ('00000000-0000-4000-8000-0000000000bb', '00000000-0000-4000-8000-0000000000b2', 'boss', 'owner', '{}', true, 'bill-b@test.invalid'),
  ('00000000-0000-4000-8000-0000000000bd', '00000000-0000-4000-8000-0000000000b4', 'boss', 'owner', '{}', true, 'bill-d@test.invalid');
-- New real stores start with no plan (made here outside the wizard, so set by hand); Bill Comp stays comp.
update app.store_subscriptions set status = 'none', source = null
  where store_id in ('00000000-0000-4000-8000-0000000000ba', '00000000-0000-4000-8000-0000000000bb', '00000000-0000-4000-8000-0000000000bd');

-- ---- Owner A: no number, then a number ----
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}';
do $$
declare a uuid := '00000000-0000-4000-8000-0000000000ba'; r jsonb;
begin
  r := public.billing_check(a, '{}');
  assert r @> '{"status": "none", "trial": "no_number", "access": "read_only", "storeName": "Bill A"}', r::text;
  assert r ->> 'userId' = '00000000-0000-4000-8000-0000000000b1', r::text;
  perform public.set_retailer_number(a, '{"retailerNumber": "123456"}');  -- allowed with no plan (lock_store_any)
  r := public.billing_check(a, '{}');
  assert r ->> 'trial' = 'eligible', r::text;
  r := public.billing_check(a, '{"reserve": true}');
  assert r ->> 'trial' = 'eligible', 'checkout opened: held for A';
end $$;

-- ---- The employee can't ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b3", "role": "authenticated"}';
do $$
declare h text := null;
begin
  begin
    perform public.billing_check('00000000-0000-4000-8000-0000000000ba', '{}');
    assert false, 'an employee got billing_check';
  exception when others then get stacked diagnostics h = pg_exception_detail; assert sqlerrm like 'Only the owner%', sqlerrm;
  end;
  begin
    perform 1 from app.subscription_events;
    assert false, 'an employee read the messages';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from app.trial_claims;
    assert false, 'someone signed in read the trial claims';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ---- Owner B, same number written another way: refused while A holds it ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b2", "role": "authenticated"}';
do $$
declare b uuid := '00000000-0000-4000-8000-0000000000bb'; r jsonb;
begin
  perform public.set_retailer_number(b, '{"retailerNumber": "12-3456"}');
  r := public.billing_check(b, '{"reserve": true}');
  assert r ->> 'trial' = 'used', 'held for A: ' || r::text;
end $$;

-- ---- A's hold lapses: B may have it; A's trial starts (RevenueCat): used for good ----
reset role;
update app.trial_claims set reserved_until = now() - interval '1 minute';
set local role authenticated;
do $$
declare r jsonb;
begin
  r := public.billing_check('00000000-0000-4000-8000-0000000000bb', '{}');
  assert r ->> 'trial' = 'eligible', 'hold over: ' || r::text;
end $$;

set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';
do $$
declare r jsonb;
begin
  r := public.service_set_subscription('00000000-0000-4000-8000-0000000000ba', jsonb_build_object('status', 'trialing',
    'plan', 'basic', 'source', 'stripe', 'willRenew', true, 'trialEnd', now() + interval '7 days',
    'periodEnd', now() + interval '7 days', 'providerCustomer', 'cus_test', 'boughtBy', '00000000-0000-4000-8000-0000000000b1',
    'fromProvider', true));
  assert r @> '{"access": "pro", "status": "trialing", "plan": "basic"}', r::text;
  -- Payment problem (twice: the first time is kept).
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000ba', '{"status": "billing_issue", "plan": "basic", "source": "stripe", "fromProvider": true}');
end $$;
reset role;
do $$
begin
  assert (select ever_subscribed and provider_customer = 'cus_test' and provider_checked_at is not null
    and bought_by = '00000000-0000-4000-8000-0000000000b1' and billing_issue_since is not null
    from app.store_subscriptions where store_id = '00000000-0000-4000-8000-0000000000ba'), 'row details';
end $$;
create temp table first_issue as select billing_issue_since t from app.store_subscriptions where store_id = '00000000-0000-4000-8000-0000000000ba';
set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';
do $$
begin
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000ba', '{"status": "billing_issue", "plan": "basic", "source": "stripe", "fromProvider": true}');
end $$;
reset role;
do $$
begin
  assert (select billing_issue_since from app.store_subscriptions where store_id = '00000000-0000-4000-8000-0000000000ba') = (select t from first_issue), 'kept';
end $$;
set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';
do $$
declare a uuid := '00000000-0000-4000-8000-0000000000ba'; r jsonb;
begin
  -- Ended within the margin (RevenueCat lists no plan then): the plan is kept (migration 0042), so Pro stays Pro.
  r := public.service_set_subscription(a, jsonb_build_object('status', 'active', 'plan', 'pro', 'source', 'stripe',
    'periodEnd', now() + interval '10 days', 'fromProvider', true));
  r := public.service_set_subscription(a, jsonb_build_object('status', 'active', 'source', 'stripe', 'willRenew', false,
    'periodEnd', now() - interval '1 minute', 'fromProvider', true));
  assert r @> '{"status": "active", "plan": "pro", "access": "pro", "willRenew": false}', 'kept the plan: ' || r::text;
  -- Refunded and ended: expired at once, read-only (billing sends expired; no margin).
  r := public.service_set_subscription(a, jsonb_build_object('status', 'expired', 'source', 'stripe',
    'periodEnd', now() - interval '1 minute', 'fromProvider', true));
  assert r @> '{"status": "expired", "plan": "pro", "access": "read_only"}', 'refund: ' || r::text;
  -- RevenueCat says nothing any more: ended, not "never had one".
  r := public.service_set_subscription(a, '{"status": "none", "fromProvider": true}');
  assert r @> '{"status": "expired", "access": "read_only"}', r::text;
  -- Comp is never touched by RevenueCat.
  r := public.service_set_subscription('00000000-0000-4000-8000-0000000000bc', '{"status": "expired", "fromProvider": true}');
  assert r @> '{"status": "comp", "access": "pro"}', r::text;
  -- Messages: kept once; a retry of one not done yet runs again; done = skipped.
  assert public.service_log_billing_event(a, '{"id": "evt-1", "type": "INITIAL_PURCHASE", "environment": "SANDBOX", "payload": {"x": 1}}');
  assert public.service_log_billing_event(a, '{"id": "evt-1", "type": "INITIAL_PURCHASE"}'), 'not done yet: again';
  perform public.service_billing_event_done(a, '{"id": "evt-1"}');
  assert not public.service_log_billing_event(a, '{"id": "evt-1", "type": "INITIAL_PURCHASE"}'), 'done: skipped';
  perform public.service_billing_event_done(a, '{"id": "evt-2-missing", "error": "x"}');  -- no row: nothing
end $$;
reset role;
do $$
begin
  -- The Stripe customer is kept for Manage Subscription.
  assert (select provider_customer from app.store_subscriptions where store_id = '00000000-0000-4000-8000-0000000000ba') = 'cus_test';
end $$;

-- ---- After the trial started: B refused, A had a plan ----
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b2", "role": "authenticated"}';
do $$
declare r jsonb;
begin
  r := public.billing_check('00000000-0000-4000-8000-0000000000bb', '{"reserve": true}');
  assert r ->> 'trial' = 'used', 'claimed: ' || r::text;
end $$;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}';
do $$
declare r jsonb;
begin
  r := public.billing_check('00000000-0000-4000-8000-0000000000ba', '{}');
  assert r ->> 'trial' = 'had_plan', r::text;
end $$;

-- ---- The claim outlives store A ----
reset role;
delete from app.stores where id = '00000000-0000-4000-8000-0000000000ba';
do $$ begin assert (select count(*) from app.trial_claims where claimed_at is not null) >= 1; end $$;
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b4", "role": "authenticated"}';
do $$
declare d uuid := '00000000-0000-4000-8000-0000000000bd'; r jsonb;
begin
  perform public.set_retailer_number(d, '{"retailerNumber": "123456"}');
  r := public.billing_check(d, '{}');
  assert r ->> 'trial' = 'used', 'store A deleted, number still used: ' || r::text;
  perform public.set_retailer_number(d, '{"retailerNumber": "654321"}');
  r := public.billing_check(d, '{}');
  assert r ->> 'trial' = 'eligible', 'another number: ' || r::text;
end $$;
reset role;

select 'billing: owner only, trial once per number (held, claimed, outlives the store), comp untouched, plan kept after the end, refund = read-only at once, none → expired, messages once, private tables' as result;
rollback;
