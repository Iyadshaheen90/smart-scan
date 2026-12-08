-- Choose Who Stays (migration 20261208000041): on Basic the active employees beyond 2 are paused (the owner's picks
-- stay first, then the longest on the store); Pro, comp, a trial and read-only pause nobody; a paused employee can't
-- get in; choose_who_stays is the owner's only, up to 2 active employees; turning one off un-pauses the next;
-- turning one on still counts everyone; employeesOver for Home's banner (Basic, or a Basic trial). Rolled back.
-- Run: node test/db/run.js choose_who_stays
begin;

insert into auth.users (id, email, aud, role) values
  ('00000000-0000-4000-8000-0000000000d1', 'cws-boss@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000d2', 'cws-ann@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000d3', 'cws-ben@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000d4', 'cws-cal@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000d5', 'cws-dee@test.invalid', 'authenticated', 'authenticated');
insert into app.stores (id, name) values ('00000000-0000-4000-8000-0000000000dd', 'Stays Store');
insert into app.store_members (store_id, user_id, username, role, permissions, active, email) values
  ('00000000-0000-4000-8000-0000000000dd', '00000000-0000-4000-8000-0000000000d1', 'boss', 'owner', '{}', true, 'cws-boss@test.invalid'),
  ('00000000-0000-4000-8000-0000000000dd', '00000000-0000-4000-8000-0000000000d2', 'ann', 'employee', '{}', true, 'cws-ann@test.invalid'),
  ('00000000-0000-4000-8000-0000000000dd', '00000000-0000-4000-8000-0000000000d3', 'ben', 'employee', '{}', true, 'cws-ben@test.invalid'),
  ('00000000-0000-4000-8000-0000000000dd', '00000000-0000-4000-8000-0000000000d4', 'cal', 'employee', '{}', true, 'cws-cal@test.invalid'),
  ('00000000-0000-4000-8000-0000000000dd', '00000000-0000-4000-8000-0000000000d5', 'dee', 'employee', '{}', false, 'cws-dee@test.invalid');

-- Helpers (this transaction only): the store's plan, who is paused (from the owner's list), can someone get in.
create function pg_temp.plan(r jsonb) returns void language plpgsql as $$
begin
  perform set_config('role', 'service_role', true);
  perform set_config('request.jwt.claims', '{"role": "service_role"}', true);
  perform public.service_set_subscription('00000000-0000-4000-8000-0000000000dd', r);
  perform set_config('role', 'authenticated', true);
end $$;
create function pg_temp.as_user(id text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-4000-8000-0000000000' || id, 'role', 'authenticated')::text, true);
end $$;
create function pg_temp.paused() returns text language plpgsql as $$
begin
  perform pg_temp.as_user('d1');
  return coalesce((select string_agg(u ->> 'username', ',' order by u ->> 'username')
    from jsonb_array_elements(public.list_users('00000000-0000-4000-8000-0000000000dd', '{}')) u where (u ->> 'paused')::boolean), '');
end $$;
create function pg_temp.gets_in(id text) returns text language plpgsql as $$
begin
  perform pg_temp.as_user(id);
  perform public.me('00000000-0000-4000-8000-0000000000dd');
  return 'in';
exception when sqlstate 'P0001' then return sqlerrm;
end $$;
create function pg_temp.over() returns integer language plpgsql as $$
begin
  perform pg_temp.as_user('d1');
  return (public.owner_home('00000000-0000-4000-8000-0000000000dd', '{}') -> 'subscription' ->> 'employeesOver')::integer;
end $$;
grant execute on all functions in schema pg_temp to authenticated, service_role;

set local role authenticated;
do $$
declare s uuid := '00000000-0000-4000-8000-0000000000dd'; r jsonb; h text;
begin
  -- Comp (Pro): nobody paused, 3 on; the Basic order is shown anyway (ann, ben stay; cal would pause).
  assert pg_temp.paused() = '', 'comp: ' || pg_temp.paused();
  assert pg_temp.over() = 0, 'comp over';
  perform pg_temp.as_user('d1');
  r := public.list_users(s, '{}');
  assert (select string_agg(u ->> 'username' || '=' || coalesce(u ->> 'staysOnBasic', '-'), ',' order by u ->> 'username')
    from jsonb_array_elements(r) u) = 'ann=true,ben=true,boss=-,cal=false,dee=-', r::text;

  -- A Basic trial: still Pro, nobody paused, but Home asks the owner (1 over).
  perform pg_temp.plan(jsonb_build_object('status', 'trialing', 'plan', 'basic', 'source', 'stripe', 'trialEnd', now() + interval '2 days'));
  assert pg_temp.paused() = '', 'trial: ' || pg_temp.paused();
  assert pg_temp.over() = 1, 'trial over: ' || pg_temp.over();
  assert pg_temp.gets_in('d4') = 'in', 'cal in a trial';

  -- Basic: the newest (cal) is paused and can't get in; the others can.
  perform pg_temp.plan(jsonb_build_object('status', 'active', 'plan', 'basic', 'source', 'stripe', 'periodEnd', now() + interval '20 days'));
  assert pg_temp.paused() = 'cal', 'basic: ' || pg_temp.paused();
  assert pg_temp.over() = 1, 'basic over';
  assert pg_temp.gets_in('d4') = 'Your store''s plan covers 2 employees. Ask the owner.', pg_temp.gets_in('d4');
  assert pg_temp.gets_in('d2') = 'in' and pg_temp.gets_in('d3') = 'in', 'ann, ben in';

  -- The owner picks ann + cal: ben is paused instead.
  perform pg_temp.as_user('d1');
  r := public.choose_who_stays(s, '{"usernames": ["ann", "CAL"]}');
  assert (select string_agg(u ->> 'username', ',') from jsonb_array_elements(r) u where (u ->> 'paused')::boolean) = 'ben', r::text;
  assert pg_temp.gets_in('d4') = 'in', 'cal in after the pick';
  assert pg_temp.gets_in('d3') like 'Your store''s plan covers 2%', 'ben out';

  -- One pick: cal stays, then the longest on the store (ann).
  perform pg_temp.as_user('d1');
  perform public.choose_who_stays(s, '{"usernames": ["cal"]}');
  assert pg_temp.paused() = 'ben', 'one pick: ' || pg_temp.paused();
  -- No picks: back to the longest on the store.
  perform pg_temp.as_user('d1');
  perform public.choose_who_stays(s, '{"usernames": []}');
  assert pg_temp.paused() = 'cal', 'no picks: ' || pg_temp.paused();

  -- Refused: 3 picks, someone off or unknown, no list, an employee.
  perform pg_temp.as_user('d1');
  begin perform public.choose_who_stays(s, '{"usernames": ["ann", "ben", "cal"]}'); assert false, '3 picks';
  exception when sqlstate 'P0001' then get stacked diagnostics h = pg_exception_hint; assert h = 'too_many', h; end;
  begin perform public.choose_who_stays(s, '{"usernames": ["dee"]}'); assert false, 'an inactive pick';
  exception when sqlstate 'P0001' then get stacked diagnostics h = pg_exception_hint; assert h = 'not_found', h; end;
  begin perform public.choose_who_stays(s, '{"usernames": ["boss"]}'); assert false, 'the owner picked';
  exception when sqlstate 'P0001' then get stacked diagnostics h = pg_exception_hint; assert h = 'not_found', h; end;
  begin perform public.choose_who_stays(s, '{}'); assert false, 'no list';
  exception when sqlstate 'P0001' then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;
  perform pg_temp.as_user('d2');
  begin perform public.choose_who_stays(s, '{"usernames": ["ann"]}'); assert false, 'an employee chose';
  exception when sqlstate 'P0001' then get stacked diagnostics h = pg_exception_hint; assert h = 'forbidden', h; end;

  -- Turning ann off un-pauses cal; turning her back on is refused (2 on); dee too.
  perform pg_temp.as_user('d1');
  perform public.set_user_active(s, '{"username": "ann", "active": false}');
  assert pg_temp.paused() = '', 'ann off: ' || pg_temp.paused();
  assert pg_temp.over() = 0, 'ann off over';
  perform pg_temp.as_user('d1');
  begin perform public.set_user_active(s, '{"username": "ann", "active": true}'); assert false, 'a 3rd turned on';
  exception when sqlstate 'P0001' then get stacked diagnostics h = pg_exception_hint; assert h = 'needs_pro', h; end;

  -- Pro: nobody paused, room for more.
  perform pg_temp.plan(jsonb_build_object('status', 'active', 'plan', 'pro', 'source', 'stripe', 'periodEnd', now() + interval '20 days'));
  perform pg_temp.as_user('d1');
  perform public.set_user_active(s, '{"username": "ann", "active": true}');
  perform public.set_user_active(s, '{"username": "dee", "active": true}');
  assert pg_temp.paused() = '', 'pro: ' || pg_temp.paused();
  assert pg_temp.over() = 0, 'pro over';

  -- Back to Basic with 4 on: the 2 longest stay.
  perform pg_temp.plan(jsonb_build_object('status', 'active', 'plan', 'basic', 'source', 'stripe', 'periodEnd', now() + interval '20 days'));
  assert pg_temp.paused() = 'cal,dee', 'basic, 4 on: ' || pg_temp.paused();
  assert pg_temp.over() = 2, 'basic, 4 on: over';

  -- Read-only: nobody paused (nobody saves there anyway); reads still work for everyone.
  perform pg_temp.plan(jsonb_build_object('status', 'expired', 'plan', 'basic', 'source', 'stripe', 'periodEnd', now() - interval '5 days'));
  assert pg_temp.paused() = '', 'read-only: ' || pg_temp.paused();
  assert pg_temp.gets_in('d5') = 'in', 'dee in, read-only';
end $$;
reset role;

select 'choose_who_stays: Basic pauses beyond 2 (picks first, then longest), Pro / comp / trial / read-only pause nobody, paused refused, owner only, up to 2 active, off un-pauses, on still counts, employeesOver' as result;
rollback;
