-- Subscriptions: Choose Who Stays (design: ~/.claude/plans/smart-scan-subscriptions-design.md, "Pro → Basic" and
-- decision 5; owner 2026-12-08: the choice lives in Manage Employees). Basic covers 2 employees; on Basic the active
-- employees beyond 2 are paused: the owner's picks stay first, then the longest on the store (the newest pause).
-- - Paused is worked out from the store's access at the moment, never saved, so it starts the moment a Basic trial
--   or a downgrade takes effect, and ends the moment the store goes Pro (or comp), with no job to run late.
--   A read-only store pauses nobody (nobody can save there anyway).
-- - The owner's picks are store_members.stays (choose_who_stays). The step-1 column `paused` was never set: replaced.
-- - A paused employee can't enter the store (the same words as before); turning someone on or inviting someone still
--   counts every active employee (Basic: 2 → needs_pro), paused or not.
-- - users_json gains paused / staysOnBasic per employee; subscription_json gains employeesOver for the owner of the
--   entered store (active employees beyond 2 while the store is on Basic or in a Basic trial: Home's banner).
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

alter table app.store_members add column stays boolean not null default false;

-- Who stays on Basic, in order: the owner's picks, then the longest on the store.
create function app.basic_order(p_store uuid) returns table (user_id uuid, n bigint)
language sql stable set search_path = '' as $$
  select m.user_id, row_number() over (order by m.stays desc, m.seq)
  from app.store_members m where m.store_id = p_store and m.role = 'employee' and m.active
$$;
create function app.is_paused(p_store uuid, p_user uuid) returns boolean
language sql stable set search_path = '' as $$
  select app.store_access(p_store) = 'basic'
    and coalesce((select o.n > 2 from app.basic_order(p_store) o where o.user_id = p_user), false)
$$;

-- Every active employee counts toward the limit, paused or not.
create or replace function app.employees_on(p_store uuid, but text default null) returns integer
language sql stable set search_path = '' as $$
  select count(*)::integer from app.store_members m
  where m.store_id = p_store and m.role = 'employee' and m.active and lower(m.username) is distinct from but
$$;

-- Paused: checked once the store is entered (the store's other members are only visible then).
select pg_temp.patch('app.enter_store(uuid, text[])',
  $x$  if m.paused then
    perform app.fail('unauthorized', format('Your store''s plan covers %s employees. Ask the owner.', app.employee_limit(p_store)));
  end if;
$x$, '');
select pg_temp.patch('app.enter_store(uuid, text[])',
  $x$  perform set_config('app.store_id', p_store::text, true);
  return m;$x$,
  $x$  perform set_config('app.store_id', p_store::text, true);
  if m.role = 'employee' and app.is_paused(p_store, m.user_id) then
    perform app.fail('unauthorized', 'Your store''s plan covers 2 employees. Ask the owner.');
  end if;
  return m;$x$);

alter table app.store_members drop column paused;

select pg_temp.patch('app.users_json()',
  $x$'signedIn', m.signed_in_at is not null)$x$,
  $x$'signedIn', m.signed_in_at is not null,
      'paused', m.role = 'employee' and app.is_paused(m.store_id, m.user_id),
      'staysOnBasic', case when m.role = 'employee' and m.active
        then (select o.n <= 2 from app.basic_order(m.store_id) o where o.user_id = m.user_id) end)$x$);

select pg_temp.patch('app.subscription_json(uuid, boolean)',
  $x$'canBuy', is_owner)$x$,
  $x$'canBuy', is_owner,
    'employeesOver', case when is_owner and p_store = app.current_store_id()
      and (app.store_access(p_store) = 'basic' or (s.status = 'trialing' and s.plan = 'basic'))
      then greatest(app.employees_on(p_store) - 2, 0) else 0 end)$x$);

-- The owner picks who stays on Basic (up to 2 active employees; none = back to the longest on the store). Allowed
-- read-only too (like Manage Employees). Answers the list, as listUsers does.
create function public.choose_who_stays(p_store uuid, req jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare picks text[];
begin
  perform app.enter_store(p_store, '{owner}');
  if jsonb_typeof(req -> 'usernames') is distinct from 'array' then perform app.fail('bad_request', 'Pick who stays.'); end if;
  select coalesce(array_agg(distinct lower(u)), '{}') into picks from jsonb_array_elements_text(req -> 'usernames') u;
  if cardinality(picks) > 2 then perform app.fail('too_many', 'Basic covers 2 employees. Pick 2.'); end if;
  if exists (select 1 from unnest(picks) p where not exists (select 1 from app.store_members m
      where m.store_id = p_store and m.role = 'employee' and m.active and lower(m.username) = p)) then
    perform app.fail('not_found', 'That employee isn''t on. Refresh and try again.');
  end if;
  perform app.lock_store_any();
  update app.store_members m set stays = lower(m.username) = any (picks)
  where m.store_id = p_store and m.role = 'employee' and m.stays is distinct from (lower(m.username) = any (picks));
  return app.users_json();
end $$;

-- ---------- Owners and grants ----------

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('app', 'public') and pg_get_userbyid(p.proowner) = 'postgres' and n.nspname || '.' || p.proname in (
      'app.basic_order', 'app.is_paused', 'public.choose_who_stays')
  loop
    execute format('alter function %s owner to smart_scan_api', f.sig);
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
grant execute on function app.basic_order(uuid), app.is_paused(uuid, uuid) to smart_scan_api;
grant execute on function public.choose_who_stays(uuid, jsonb) to authenticated;

revoke create on schema app, public from smart_scan_api;
