-- Subscriptions: an ended subscription keeps its plan (found in the sandbox refund test 2026-12-08). Once a
-- subscription ends, RevenueCat lists no entitlements for it, so billing sent plan null; during the 48-hour margin
-- store_access then read a Pro store as Basic (Pro features off, employees beyond 2 paused for two days).
-- From RevenueCat (fromProvider), no plan now keeps the one the row had. Tests and support still set any row.
grant create on schema app, public to smart_scan_api;

create function pg_temp.patch(fn regprocedure, old text, new text, times integer default 1) returns void
language plpgsql as $$
declare def text := pg_get_functiondef(fn); n integer;
begin
  n := (length(def) - length(replace(def, old, ''))) / length(old);
  if (times > 0 and n <> times) or (times = 0 and n < 1) then
    raise exception 'patch %: found % time(s): %', fn, n, left(old, 80);
  end if;
  execute replace(def, old, new);
end $$;

select pg_temp.patch('public.service_set_subscription(uuid, jsonb)',
  $x$plan = req ->> 'plan', status = st,$x$,
  $x$plan = case when provider and req ->> 'plan' is null then old.plan else req ->> 'plan' end, status = st,$x$);

revoke create on schema app, public from smart_scan_api;
