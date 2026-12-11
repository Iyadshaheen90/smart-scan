-- Notification center, part 1 (migration 20261202000036). Store A has no packs, so a close and a shift close need no
-- scans. People: ownera (owner), rec (Receive shipments), sara (no permissions). Checked: who sees what, no dollars for
-- employees, the doer has it read, one and all marked read, Close Not Sent to the owner and that person, the
-- settings (switches per person, saving, refusals), Theft Report Sent needs the permission, Problem Report Updated
-- only to the sender, the history events, Employee Left, 60 days, delete + mark unread (0043: per person). Store B
-- sees none of A's. Rolled back.
-- Run: node test/db/run.js notifications
begin;

insert into auth.users (id, email, aud, role) values
  ('00000000-0000-4000-8000-0000000000a1', 'owner-a@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000a2', 'rec-a@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000a3', 'sara-a@test.invalid', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000b1', 'owner-b@test.invalid', 'authenticated', 'authenticated');
insert into app.stores (id, name) values
  ('00000000-0000-4000-8000-00000000000a', 'Store A'),
  ('00000000-0000-4000-8000-00000000000b', 'Store B');
insert into app.store_members (store_id, user_id, username, role, permissions, active, email) values
  ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-0000000000a1', 'ownera', 'owner', '{}', true, 'owner-a@test.invalid'),
  ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-0000000000a2', 'rec', 'employee', '{receive_shipments}', true, 'rec-a@test.invalid'),
  ('00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-0000000000a3', 'Sara', 'employee', '{}', true, 'sara-a@test.invalid'),
  ('00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-0000000000b1', 'ownerb', 'owner', '{}', true, 'owner-b@test.invalid');
insert into app.slots (store_id, box, slot_number, price) values ('00000000-0000-4000-8000-00000000000a', 1, 1, 20);
insert into app.games (store_id, game_number, price, tickets_per_pack) values ('00000000-0000-4000-8000-00000000000a', '1747', 20, 30);

set local role authenticated;

-- ---- rec: a shipment and a shift close ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb;
begin
  perform public.save_back_stock(s, '{"mode": "shipment", "lines": [{"gameNumber": "1747", "packs": 2, "packNumbers": ["0000011", "0000012"]}]}');
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = 1 and (r ->> 'unread')::int = 0, 'the doer has it read ' || r::text;
  assert r -> 'items' -> 0 ->> 'kind' = 'shipment_received' and r -> 'items' -> 0 -> 'unread' = 'false'::jsonb, r::text;
  assert r -> 'items' -> 0 -> 'data' @> '{"packs": 2, "by": "rec"}' and not (r -> 'items' -> 0 -> 'data' ? 'dollars'),
    'employees never see dollars ' || r::text;
  assert r -> 'items' -> 0 ->> 'date' ~ '^\d{4}-\d{2}-\d{2}$' and r -> 'items' -> 0 ->> 'time' ~ '^\d{1,2}:\d{2} [AP]M$', r::text;
  perform public.submit_shift_close(s, '{"entries": []}');
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = 1, 'the shift close is for the owner only ' || r::text;
  r := public.notification_settings(s, '{}');
  assert r -> 'switches' = '["day_not_closed", "close_not_sent", "shipment_received", "problem_report"]'::jsonb, r::text;
  assert r -> 'hideDollars' is null and r -> 'quietHours' = 'true'::jsonb and (r ->> 'quietStart')::int = 23
    and (r ->> 'quietEnd')::int = 7 and r -> 'off' = '[]'::jsonb, r::text;
end $$;

-- ---- Sara (no permissions): sees neither; her Close Not Sent ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a3", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb; h text;
begin
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = 0 and (public.notification_count(s, '{}') ->> 'unread')::int = 0, r::text;
  perform public.close_not_sent(s, '{"date": "2026-12-01", "shift": true}');
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = 1 and r -> 'items' -> 0 -> 'data' @> '{"date": "2026-12-01", "shift": true, "by": "Sara"}', r::text;
  begin perform public.close_not_sent(s, '{"date": "yesterday"}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;
  r := public.notification_settings(s, '{}');
  assert r -> 'switches' = '["day_not_closed", "close_not_sent", "problem_report"]'::jsonb, r::text;
  begin perform public.save_notification_settings(s, '{"off": ["day_closed"]}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', 'not her switch'; end;
  begin perform public.theft_report_sent(s, '{"packs": 3}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'forbidden', h; end;
  r := public.save_notification_settings(s, '{"off": ["close_not_sent"], "quietHours": false, "hideDollars": true}');
  assert r -> 'off' = '["close_not_sent"]'::jsonb and r -> 'quietHours' = 'false'::jsonb and r -> 'hideDollars' is null, r::text;
end $$;

-- ---- Owner: everything for the owner, with dollars ----
reset role;
select set_config('test.shift', id, true) from app.shift_closes where store_id = '00000000-0000-4000-8000-00000000000a';
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb; first_id bigint; h text; shift_id text;
begin
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = 3 and (r ->> 'unread')::int = 3, r::text;
  assert r -> 'items' -> 0 ->> 'kind' = 'close_not_sent' and r -> 'items' -> 1 ->> 'kind' = 'shift_closed'
    and r -> 'items' -> 2 ->> 'kind' = 'shipment_received', 'newest first ' || r::text;
  assert r -> 'items' -> 1 -> 'data' @> '{"who": "rec", "tickets": 0, "dollars": 0}', r::text;
  assert (r -> 'items' -> 2 -> 'data' ->> 'dollars')::numeric = 1200, '2 packs x 30 tickets x $20 ' || r::text;
  first_id := (r -> 'items' -> 2 ->> 'id')::bigint;
  r := public.mark_notifications_read(s, jsonb_build_object('ids', jsonb_build_array(first_id)));
  assert (r ->> 'unread')::int = 2, r::text;
  assert (public.list_notifications(s, '{}') -> 'items' -> 2 -> 'unread') = 'false'::jsonb, 'that one is read';
  r := public.mark_notifications_read(s, '{"all": true}');
  assert (r ->> 'unread')::int = 0 and (public.notification_count(s, '{}') ->> 'unread')::int = 0, r::text;
  begin perform public.mark_notifications_read(s, '{}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;

  -- Changes to history, and the owner's own close (read for them).
  shift_id := current_setting('test.shift');
  perform public.delete_shift_close(s, jsonb_build_object('shiftId', shift_id));
  perform public.submit_close(s, '{"entries": []}');
  perform public.reopen_close(s, '{}');
  r := public.list_notifications(s, '{}');
  assert r -> 'items' -> 0 ->> 'kind' = 'close_reopened' and r -> 'items' -> 1 ->> 'kind' = 'day_closed'
    and r -> 'items' -> 2 ->> 'kind' = 'shift_close_deleted' and (r ->> 'unread')::int = 0, r::text;
  assert r -> 'items' -> 1 -> 'data' @> '{"tickets": 0, "dollars": 0, "by": "ownera"}' and r -> 'items' -> 1 -> 'data' ? 'at', r::text;
  assert r -> 'items' -> 2 -> 'data' @> '{"count": 1, "who": "rec", "by": "ownera"}', r::text;

  -- Settings: every switch (Pro store), all on; one off; unknown refused.
  r := public.notification_settings(s, '{}');
  assert jsonb_array_length(r -> 'switches') = 14 and r -> 'hideDollars' = 'false'::jsonb, r::text;
  r := public.save_notification_settings(s, '{"off": ["day_closed", "history"], "quietStart": 22, "quietEnd": 6, "hideDollars": true}');
  assert r -> 'off' @> '["day_closed", "history"]' and (r ->> 'quietStart')::int = 22 and (r ->> 'quietEnd')::int = 6
    and r -> 'hideDollars' = 'true'::jsonb and r -> 'quietHours' = 'true'::jsonb, r::text;
  r := public.save_notification_settings(s, '{"quietHours": false}');
  assert r -> 'off' @> '["day_closed", "history"]' and (r ->> 'quietStart')::int = 22 and r -> 'quietHours' = 'false'::jsonb,
    'left out = unchanged ' || r::text;
  begin perform public.save_notification_settings(s, '{"off": ["nope"]}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;
  begin perform public.save_notification_settings(s, '{"quietStart": 24}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;

  -- Theft Report Sent (owner may; it's read for them).
  perform public.theft_report_sent(s, '{"packs": 3}');
  assert public.list_notifications(s, '{}') -> 'items' -> 0 -> 'data' @> '{"packs": 3}', 'theft report';
end $$;

-- ---- rec sees the shipment only; leaves the store ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a2", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb;
begin
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = 1 and r -> 'items' -> 0 ->> 'kind' = 'shipment_received', r::text;
  perform public.leave_store(s, '{}');
end $$;

-- ---- Store B: none of A's ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000b1", "role": "authenticated"}';
do $$
begin
  assert jsonb_array_length(public.list_notifications('00000000-0000-4000-8000-00000000000b', '{}') -> 'items') = 0, 'store B';
end $$;

-- ---- Support updates Sara's report: only she sees it ----
reset role;
insert into app.problem_reports (store_id, username, role, area, description, status)
  values ('00000000-0000-4000-8000-00000000000a', 'Sara', 'employee', 'close', 'It broke on me', 'received');
select set_config('test.report', max(id)::text, true) from app.problem_reports where store_id = '00000000-0000-4000-8000-00000000000a';
set local role service_role;
set local request.jwt.claims = '{"role": "service_role"}';
select public.service_set_problem_status('00000000-0000-4000-8000-00000000000a', current_setting('test.report')::bigint, 'fixed');
reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a3", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb;
begin
  r := public.list_notifications(s, '{}');
  assert r -> 'items' -> 0 ->> 'kind' = 'problem_report' and r -> 'items' -> 0 -> 'unread' = 'true'::jsonb
    and r -> 'items' -> 0 -> 'data' @> jsonb_build_object('status', 'fixed', 'number', current_setting('test.report')::bigint), r::text;
  assert (public.notification_count(s, '{}') ->> 'unread')::int = 1, 'one unread';
end $$;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb;
begin
  r := public.list_notifications(s, '{}');
  assert not exists (select 1 from jsonb_array_elements(r -> 'items') x where x ->> 'kind' = 'problem_report'), 'only the sender';
  assert r -> 'items' -> 0 ->> 'kind' = 'employee_left' and r -> 'items' -> 0 -> 'data' @> '{"who": "rec"}'
    and r -> 'items' -> 0 -> 'unread' = 'true'::jsonb, r::text;
end $$;

-- ---- 60 days: older ones don't show ----
reset role;
update app.notifications set created_at = now() - interval '61 days'
  where store_id = '00000000-0000-4000-8000-00000000000a' and kind = 'employee_left';
set local role authenticated;
do $$
begin
  assert not exists (select 1 from jsonb_array_elements(public.list_notifications('00000000-0000-4000-8000-00000000000a', '{}') -> 'items') x
    where x ->> 'kind' = 'employee_left'), 'older than 60 days';
end $$;

-- ---- Delete and Mark Unread (migration 0043): for that person only ----
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; r jsonb; target bigint; total int; h text;
begin
  perform public.mark_notifications_read(s, '{"all": true}');
  r := public.list_notifications(s, '{}');
  total := jsonb_array_length(r -> 'items');
  -- Sara's Close Not Sent: she sees it too, so her list shows a delete is the owner's only.
  select (x ->> 'id')::bigint into target from jsonb_array_elements(r -> 'items') x
    where x ->> 'kind' = 'close_not_sent' and x -> 'data' ->> 'by' = 'Sara';
  assert target is not null, r::text;
  perform set_config('test.deleted', target::text, true);
  r := public.mark_notifications_unread(s, jsonb_build_object('ids', jsonb_build_array(target)));
  assert (r ->> 'unread')::int = 1, 'unread again ' || r::text;
  assert exists (select 1 from jsonb_array_elements(public.list_notifications(s, '{}') -> 'items') x
    where (x ->> 'id')::bigint = target and x -> 'unread' = 'true'::jsonb), 'shows unread';
  r := public.delete_notifications(s, jsonb_build_object('ids', jsonb_build_array(target)));
  assert (r ->> 'unread')::int = 0 and (public.notification_count(s, '{}') ->> 'unread')::int = 0, 'not counted ' || r::text;
  r := public.list_notifications(s, '{}');
  assert jsonb_array_length(r -> 'items') = total - 1
    and not exists (select 1 from jsonb_array_elements(r -> 'items') x where (x ->> 'id')::bigint = target), 'gone ' || r::text;
  -- Unread on a deleted one does nothing it can show; deleting again is fine.
  perform public.mark_notifications_unread(s, jsonb_build_object('ids', jsonb_build_array(target)));
  assert (public.notification_count(s, '{}') ->> 'unread')::int = 0, 'a deleted one is never counted';
  perform public.delete_notifications(s, jsonb_build_object('ids', jsonb_build_array(target)));
  begin perform public.delete_notifications(s, '{}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;
  begin perform public.mark_notifications_unread(s, '{"ids": []}'); raise exception 'x';
  exception when others then get stacked diagnostics h = pg_exception_hint; assert h = 'bad_request', h; end;
end $$;
set local request.jwt.claims = '{"sub": "00000000-0000-4000-8000-0000000000a3", "role": "authenticated"}';
do $$
declare s uuid := '00000000-0000-4000-8000-00000000000a'; target bigint := current_setting('test.deleted')::bigint; r jsonb;
begin
  assert exists (select 1 from jsonb_array_elements(public.list_notifications(s, '{}') -> 'items') x
    where (x ->> 'id')::bigint = target), 'still there for Sara';
  -- Her own delete is hers alone too.
  r := public.delete_notifications(s, jsonb_build_object('ids', jsonb_build_array(target)));
  assert not exists (select 1 from jsonb_array_elements(public.list_notifications(s, '{}') -> 'items') x
    where (x ->> 'id')::bigint = target), 'gone for Sara';
end $$;
reset role;
do $$
begin
  assert (select count(*) from app.notification_hides where notification_id = current_setting('test.deleted')::bigint) = 2,
    'one row per person';
end $$;

reset role;
select 'notifications: who sees what, no dollars for employees, read, settings, history, people, problem reports, 60 days, delete + unread' as result;
rollback;
