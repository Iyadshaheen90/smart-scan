-- Notification center part 2 (migration 20261202000037): store hours, and the timed notifications with the store's
-- clock moved (test_now). Store A: open 8 AM - 11 PM, closed Sundays; slot 1-1 has game 1747 live (none in the back),
-- slot 1-2 is empty (its 2222 pack sold out) with 2222 in the back. People: ownera, loader (Load packs), sara (none).
-- Checked: saving hours (owner only, refusals), the close time (after midnight too; no hours = the day's end), the
-- reminder at 15 minutes before close (once), missed (not for a closed Sunday), Running Low (once, again after stock
-- came and went), Ready to Restock after 30 minutes (grouped, once), Monday 9 AM Weekly Summary + Settling, the quiet
-- pass, and who sees which. Rolled back.
-- Run: node test/db/run.js timed_notifications
begin;

insert into auth.users (id, email, aud, role) values
  ('00000000-0000-4000-8000-0000000000a1', 'owner-a@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000a2', 'loader-a@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000a3', 'sara-a@test.invalid', 'authenticated', 'authenticated');
insert into app.stores (id, name, created_at, is_test) values ('00000000-0000-4000-8000-00000000000a', 'Store A', '2026-10-01', true);
insert into app.store_members (store_id, user_id, username, role, permissions, active, email) values
  ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-0000000000a1', 'ownera', 'owner', '{}', true, 'owner-a@test.invalid'),
  ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-0000000000a2', 'loader', 'employee', '{load_packs}', true, 'loader-a@test.invalid'),
  ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-0000000000a3', 'sara', 'employee', '{}', true, 'sara-a@test.invalid');
insert into app.slots (store_id, box, slot_number, price, last_game_number) values
  ('00000000-0000-4000-8000-00000000000a', 1, 1, 20, '1747'),
  ('00000000-0000-4000-8000-00000000000a', 1, 2, 10, '2222');
insert into app.games (store_id, game_number, price, tickets_per_pack, unnumbered_in_back) values
  ('00000000-0000-4000-8000-00000000000a', '1747', 20, 30, 0),
  ('00000000-0000-4000-8000-00000000000a', '2222', 10, 50, 2);
insert into app.packs (store_id, game_number, pack_number, status, box, slot_number, price, top_ticket, activation_ticket,
  activated_on, took_from_back, received_on) values
  ('00000000-0000-4000-8000-00000000000a', '1747', '0000001', 'live', 1, 1, 20, 5, 29, '2026-10-10', true, '2026-10-01');

-- ---- Store hours (owner only) ----
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb; h text;
  open_day jsonb := '{"open": "08:00", "close": "23:00"}';
begin
  assert public.store_hours(s, '{}') = '{"hours": null}'::jsonb, 'not set';
  begin perform public.save_store_hours(s, '{"hours": [null]}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_hours', h; end;
  begin perform public.save_store_hours(s, jsonb_build_object('hours', jsonb_build_array(null, open_day, open_day, open_day,
      open_day, open_day, '{"open": "08:00", "close": "08:00"}'::jsonb))); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_hours', 'same open and close'; end;
  begin perform public.save_store_hours(s, jsonb_build_object('hours', jsonb_build_array(null, open_day, open_day, open_day,
      open_day, open_day, '{"open": "08:00", "close": "23:10"}'::jsonb))); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_hours', 'quarter hours only'; end;
  r := public.save_store_hours(s, jsonb_build_object('hours', jsonb_build_array(null, open_day, open_day, open_day, open_day, open_day, open_day)));
  assert jsonb_array_length(r -> 'hours') = 7 and r -> 'hours' -> 0 = 'null'::jsonb, r::text;
  assert public.store_hours(s, '{}') -> 'hours' -> 1 = open_day, 'saved';
end $$;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}';
do $$
declare h text;
begin
  begin perform public.save_store_hours('00000000-0000-4000-8000-00000000000a', '{"hours": null}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'forbidden', h; end;
end $$;

-- ---- The clock (as postgres, like the job: nobody signed in) ----
reset role;
select set_config('request.jwt.claims', '', true);
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; n integer;
  kinds text[];
begin
  perform set_config('app.store_id', s::text, true);
  -- The close time: 11 PM; after midnight when it's before the open; no hours = the business day's end.
  assert app.closing_time('2026-12-01') = '2026-12-01 23:00', app.closing_time('2026-12-01')::text;
  assert app.closing_time('2026-11-29') is null, 'closed Sundays';
  update app.stores set business_hours = jsonb_set(business_hours, '{2}', '{"open": "08:00", "close": "02:00"}') where id = s;
  assert app.closing_time('2026-12-01') = '2026-12-02 02:00', 'after midnight';
  update app.stores set business_hours = null where id = s;
  assert app.closing_time('2026-12-01') = '2026-12-02 00:00', 'no hours: the day''s end';
  update app.stores set business_hours = '[null, {"open": "08:00", "close": "23:00"}, {"open": "08:00", "close": "23:00"},
    {"open": "08:00", "close": "23:00"}, {"open": "08:00", "close": "23:00"}, {"open": "08:00", "close": "23:00"},
    {"open": "08:00", "close": "23:00"}]'::jsonb where id = s;

  -- Sunday Nov 29 was closed: Monday morning says nothing about it. (Running Low marks 1747 here: sent once.)
  update app.stores set test_now = '2026-11-30 00:10' where id = s;
  n := app.timed_notifications(s);
  select array_agg(kind order by id) into kinds from app.notifications where store_id = s;
  assert kinds = '{running_low}', 'no missed Sunday ' || coalesce(kinds::text, 'none');
  assert (select data from app.notifications where store_id = s and kind = 'running_low') = '{"game": "1747"}', 'low';

  -- Tuesday Dec 1, 10:44 PM: not yet; 10:46 PM: the reminder, once. (Monday Nov 30 missed: sent at the first run.)
  update app.stores set test_now = '2026-12-01 22:44' where id = s;
  perform app.timed_notifications(s);
  assert not exists (select 1 from app.notifications where store_id = s and data ->> 'reminder' = 'true'), 'too early';
  assert exists (select 1 from app.notifications where store_id = s and kind = 'day_not_closed'
    and data @> '{"date": "2026-11-30", "missed": true, "until": "12:00 PM"}'), 'Monday missed';
  update app.stores set test_now = '2026-12-01 22:46' where id = s;
  perform app.timed_notifications(s);
  perform app.timed_notifications(s);
  assert (select count(*) from app.notifications where store_id = s and data @> '{"date": "2026-12-01", "reminder": true, "close": "23:00"}') = 1, 'one reminder';
  assert (select audience from app.notifications where store_id = s and data ->> 'reminder' = 'true') = '{everyone}', 'to everyone';

  -- Closed in time: Wednesday's first run says nothing about Tuesday.
  insert into app.daily_closes (store_id, close_date, total_tickets, total_dollars, live_slot_count, inventory_value, close_id, closed_by, closed_at)
  values (s, '2026-12-01', 10, 200, 1, 500, 'c1', 'ownera', '2026-12-02 06:50+00');
  update app.stores set test_now = '2026-12-02 00:05' where id = s;
  perform app.timed_notifications(s);
  assert not exists (select 1 from app.notifications where store_id = s and data @> '{"date": "2026-12-01", "missed": true}'), 'it was closed';

  -- Running Low again only after 1747 had packs in the back.
  perform app.timed_notifications(s);
  assert (select count(*) from app.notifications where store_id = s and kind = 'running_low') = 1, 'once';
  update app.games set unnumbered_in_back = 1 where store_id = s and game_number = '1747';
  perform app.timed_notifications(s);
  update app.games set unnumbered_in_back = 0 where store_id = s and game_number = '1747';
  perform app.timed_notifications(s);
  assert (select count(*) from app.notifications where store_id = s and kind = 'running_low') = 2, 'again';

  -- Ready to Restock: the 2222 pack in 1-2 sold out at 12:00; at 12:20 nothing, at 12:31 the slot.
  insert into app.packs (store_id, game_number, pack_number, status, box, slot_number, price, top_ticket, activation_ticket,
    activated_on, took_from_back, received_on, ended_on, ended_at, end_reason)
  values (s, '2222', '0000001', 'sold_out', 1, 2, 10, 0, 49, '2026-11-20', true, '2026-11-01', '2026-12-02',
    timestamp '2026-12-02 12:00' at time zone 'America/Los_Angeles', 'sold_out');
  update app.stores set test_now = '2026-12-02 12:20' where id = s;
  perform app.timed_notifications(s);
  assert not exists (select 1 from app.notifications where store_id = s and kind = 'ready_to_restock'), 'not 30 minutes yet';
  update app.stores set test_now = '2026-12-02 12:31' where id = s;
  perform app.timed_notifications(s);
  perform app.timed_notifications(s);
  assert (select count(*) from app.notifications where store_id = s and kind = 'ready_to_restock') = 1, 'once';
  assert (select data from app.notifications where store_id = s and kind = 'ready_to_restock')
    = '{"slots": [{"box": 1, "slot": 2, "game": "2222"}]}', 'the slot';

  -- Monday Dec 7, 8:59 AM: nothing weekly; 9:05 AM: last week's summary and Settling (1747 live since Oct 10).
  insert into app.daily_closes (store_id, close_date, total_tickets, total_dollars, live_slot_count, inventory_value, close_id, closed_by, closed_at)
  values (s, '2026-12-05', 30, 600, 1, 500, 'c2', 'ownera', '2026-12-06 06:50+00');
  update app.stores set test_now = '2026-12-07 08:59' where id = s;
  perform app.timed_notifications(s);
  assert not exists (select 1 from app.notifications where store_id = s and kind in ('weekly_summary', 'settling')), 'not yet';
  update app.stores set test_now = '2026-12-07 09:05' where id = s;
  perform app.timed_notifications(s);
  perform app.timed_notifications(s);
  assert (select data from app.notifications where store_id = s and kind = 'weekly_summary')
    = '{"from": "2026-11-30", "to": "2026-12-06", "dollars": 800, "tickets": 40, "closes": 2, "packsSoldOut": 1}',
    (select data::text from app.notifications where store_id = s and kind = 'weekly_summary');
  assert (select data from app.notifications where store_id = s and kind = 'settling') = '{"packs": 1}', 'settling';
  assert (select audience from app.notifications where store_id = s and kind = 'weekly_summary') = '{owner}', 'owner';

  -- The quiet pass marks, sends nothing.
  update app.stores set test_now = '2026-12-08 22:50' where id = s;
  n := (select count(*) from app.notifications where store_id = s);
  assert app.timed_notifications(s, true) = 0, 'quiet';
  assert (select count(*) from app.notifications where store_id = s) = n, 'nothing sent';
  assert exists (select 1 from app.notification_marks where store_id = s and key = 'remind:2026-12-08'), 'but marked';
end $$;

-- ---- Who sees which ----
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a3", "role": "authenticated"}';
do $$
declare r jsonb;
begin
  r := public.list_notifications('00000000-0000-4000-8000-00000000000a', '{}');
  assert not exists (select 1 from jsonb_array_elements(r -> 'items') x where x ->> 'kind' <> 'day_not_closed'), 'sara: Day Not Closed only ' || r::text;
  assert jsonb_array_length(r -> 'items') = 2, r::text;
end $$;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}';
do $$
declare r jsonb;
begin
  r := public.list_notifications('00000000-0000-4000-8000-00000000000a', '{}');
  assert (select count(*) from jsonb_array_elements(r -> 'items') x where x ->> 'kind' in ('running_low', 'ready_to_restock')) = 3, r::text;
  assert not exists (select 1 from jsonb_array_elements(r -> 'items') x where x ->> 'kind' in ('weekly_summary', 'settling')), 'owner only';
end $$;

reset role;
select 'timed notifications: store hours, close time, reminder, missed, closed Sunday, running low, restock after 30 min, Monday weekly + settling, quiet, who sees' as result;
rollback;
