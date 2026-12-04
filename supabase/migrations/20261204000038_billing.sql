-- Subscriptions step 3 (owner 2026-12-04; design: ~/.claude/plans/smart-scan-subscriptions-design.md): what the
-- `billing` Edge Function needs from the database. Stripe and RevenueCat never talk to the pages: RevenueCat tells
-- `billing` something changed, `billing` asks RevenueCat what is true now and writes it here with
-- service_set_subscription. Website checkout (step 4) asks billing_check first, as the owner.
-- - The free trial: 7 days, once per retailer number, ever (trial_claims). The number itself is never stored here,
--   only an HMAC of its digits with a key kept in Vault, so a claim survives the store and the account being deleted
--   and still says nothing about whose number it was. Only postgres can read Vault, so the three trial helpers are
--   owned by postgres (like the retailer number helpers in 0014) and touch only the store the request entered.
-- - subscription_events: every RevenueCat message as it came (a repeat has the same id and is skipped), for support.
-- - store_subscriptions gains provider_customer (the Stripe customer, for Manage Subscription) and ever_subscribed
--   (a store that ever had a trial or a paid plan gets no trial again, and "none" from RevenueCat then means ended).
grant create on schema app, public to smart_scan_api;

alter table app.store_subscriptions add column provider_customer text;
alter table app.store_subscriptions add column ever_subscribed boolean not null default false;

-- ---------- What RevenueCat sent ----------

create table app.subscription_events (
  event_id text primary key,
  store_id uuid not null,  -- no foreign key: kept after the store is deleted, for support
  type text not null,
  environment text,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  error text
);
alter table app.subscription_events enable row level security;
alter table app.subscription_events force row level security;
create policy entered_store on app.subscription_events for all to smart_scan_api
  using (store_id = app.current_store_id()) with check (store_id = app.current_store_id());
grant select, insert, update on app.subscription_events to smart_scan_api;

-- ---------- Trial claims (no store link; only the postgres-owned helpers below read or write it) ----------

create table app.trial_claims (
  fingerprint text primary key,
  claimed_at timestamptz,        -- set when the trial really started; never cleared
  reserved_for uuid,             -- the store that was offered it (checkout opened), for 30 minutes
  reserved_until timestamptz
);
alter table app.trial_claims enable row level security;
alter table app.trial_claims force row level security;
-- No policy and no grant: nobody but postgres (the helpers) can see it.

-- The HMAC key, made once (64 hex characters). Kept in Vault like the retailer numbers.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'trial_claims_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'trial_claims_key',
      'Smart Scan: key for the free-trial fingerprints of retailer numbers');
  end if;
end $$;

-- The entered store's fingerprint, or null with no retailer number.
create function app.trial_fingerprint() returns text
language plpgsql security definer set search_path = '' as $$
declare digits text := regexp_replace(coalesce(app.store_retailer_number(), ''), '\D', '', 'g');
begin
  if app.current_store_id() is null or digits = '' then return null; end if;
  return encode(extensions.hmac(digits, (select s.decrypted_secret from vault.decrypted_secrets s
    where s.name = 'trial_claims_key'), 'sha256'), 'hex');
end $$;

-- eligible | no_number | used. reserve: also hold it for the entered store for 30 minutes (checkout is open), so two
-- accounts with the same number can't both start one. The same store asking again just renews its hold.
create function app.trial_state(reserve boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare fp text := app.trial_fingerprint(); c app.trial_claims;
begin
  if fp is null then return 'no_number'; end if;
  select * into c from app.trial_claims where fingerprint = fp for update;
  if c.claimed_at is not null then return 'used'; end if;
  if c.reserved_until > now() and c.reserved_for is distinct from app.current_store_id() then return 'used'; end if;
  if reserve then
    insert into app.trial_claims (fingerprint, reserved_for, reserved_until)
    values (fp, app.current_store_id(), now() + interval '30 minutes')
    on conflict (fingerprint) do update set reserved_for = excluded.reserved_for, reserved_until = excluded.reserved_until;
  end if;
  return 'eligible';
end $$;

-- A trial started for the entered store: its number's trial is used, for good.
create function app.trial_claim() returns void
language plpgsql security definer set search_path = '' as $$
declare fp text := app.trial_fingerprint();
begin
  if fp is null then return; end if;
  insert into app.trial_claims (fingerprint, claimed_at) values (fp, now())
  on conflict (fingerprint) do update set claimed_at = coalesce(app.trial_claims.claimed_at, now());
end $$;

revoke execute on function app.trial_fingerprint(), app.trial_state(boolean), app.trial_claim()
  from public, anon, authenticated, service_role;
grant execute on function app.trial_fingerprint(), app.trial_state(boolean), app.trial_claim() to smart_scan_api;

-- ---------- The owner, before checkout / Manage Subscription / Restore (billing function, with their sign-in) ----------

-- req: { reserve: true } holds the trial when the store gets one (checkout is about to open).
-- trial: eligible | no_number | used | had_plan | not_now (the store already has a plan or is comp).
create function public.billing_check(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members; s app.store_subscriptions; trial text;
begin
  m := app.enter_store(p_store, '{owner}');
  perform app.lock_store_any();
  select * into s from app.store_subscriptions where store_id = p_store;
  trial := case
    when s.status in ('comp', 'trialing', 'active', 'billing_issue') then 'not_now'
    when coalesce(s.ever_subscribed, false) then 'had_plan'
    else app.trial_state(coalesce((req ->> 'reserve')::boolean, false)) end;
  return jsonb_build_object('storeName', (select name from app.stores where id = p_store), 'userId', app.uid(),
    'status', coalesce(s.status, 'none'), 'source', s.source, 'plan', s.plan, 'access', app.store_access(p_store),
    'providerCustomer', s.provider_customer, 'trial', trial);
end $$;

-- ---------- Writing the row (service key) ----------

-- Tests and support set any row; billing sends fromProvider: true, which never touches a comp store (Route 66
-- Liquor stays free whatever RevenueCat says) and turns "none" into "expired" for a store that had a plan.
create or replace function public.service_set_subscription(p_store uuid, req jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare old app.store_subscriptions; st text := coalesce(req ->> 'status', 'none');
  provider boolean := coalesce((req ->> 'fromProvider')::boolean, false);
begin
  perform app.require_service_role();
  perform set_config('app.store_id', p_store::text, true);
  if not exists (select 1 from app.stores where id = p_store) then perform app.fail('no_store', 'No such store.'); end if;
  select * into old from app.store_subscriptions where store_id = p_store for update;
  if provider and old.status = 'comp' then return app.subscription_json(p_store, true); end if;
  if provider and st = 'none' and old.ever_subscribed then st := 'expired'; end if;
  update app.store_subscriptions set
    plan = req ->> 'plan', status = st, source = req ->> 'source',
    product_id = req ->> 'productId', will_renew = coalesce((req ->> 'willRenew')::boolean, false),
    period_end = (req ->> 'periodEnd')::timestamptz, trial_end = (req ->> 'trialEnd')::timestamptz,
    billing_issue_since = case when st <> 'billing_issue' then null
      else coalesce(old.billing_issue_since, (req ->> 'billingIssueSince')::timestamptz, now()) end,
    provider_customer = coalesce(req ->> 'providerCustomer', old.provider_customer),
    bought_by = coalesce((req ->> 'boughtBy')::uuid, old.bought_by),
    ever_subscribed = old.ever_subscribed or st in ('trialing', 'active', 'billing_issue'),
    provider_checked_at = case when provider then now() else old.provider_checked_at end,
    updated_at = now()
  where store_id = p_store;
  if st = 'trialing' then perform app.trial_claim(); end if;
  return app.subscription_json(p_store, true);
end $$;

-- A RevenueCat message, kept once. Answers false for one already seen and done (a retry), so billing skips it.
create function public.service_log_billing_event(p_store uuid, req jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare done timestamptz;
begin
  perform app.require_service_role();
  perform set_config('app.store_id', p_store::text, true);
  insert into app.subscription_events (event_id, store_id, type, environment, payload)
  values (req ->> 'id', p_store, coalesce(req ->> 'type', '?'), req ->> 'environment', coalesce(req -> 'payload', '{}'))
  on conflict (event_id) do nothing;
  select processed_at into done from app.subscription_events where event_id = req ->> 'id';
  return done is null;
end $$;

create function public.service_billing_event_done(p_store uuid, req jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_service_role();
  perform set_config('app.store_id', p_store::text, true);
  update app.subscription_events set processed_at = case when req ->> 'error' is null then now() end,
    error = req ->> 'error' where event_id = req ->> 'id';
end $$;

-- ---------- Owners and grants ----------

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and pg_get_userbyid(p.proowner) = 'postgres' and p.proname in (
      'billing_check', 'service_set_subscription', 'service_log_billing_event', 'service_billing_event_done')
  loop
    execute format('alter function %s owner to smart_scan_api', f.sig);
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
grant execute on function public.billing_check(uuid, jsonb) to authenticated;
grant execute on function public.service_set_subscription(uuid, jsonb), public.service_log_billing_event(uuid, jsonb),
  public.service_billing_event_done(uuid, jsonb) to service_role;

revoke create on schema app, public from smart_scan_api;
