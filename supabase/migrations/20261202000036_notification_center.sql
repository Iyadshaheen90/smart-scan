-- Notification center, part 1 (~/.claude/plans/smart-scan-notifications-design.md; owner decisions 2026-11-16,
-- 2026-11-20, 2026-12-02). Database only (no Sheets version).
-- - app.notifications: one row per event, with who may see it (audience) and its numbers (data). The pages write the
--   words; dollars are taken out for employees. Rows older than 60 days are deleted.
-- - app.notification_reads: what each person has read. The person who did something has it read from the start.
-- - app.notification_settings: each person's switches per store (every one starts on), Hide Dollar Amounts, Quiet
--   Hours (on, 11 PM - 7 AM). Saved now; they act on phone alerts when push comes with the store apps. A switch never
--   hides a notification from the list (owner chose that).
-- Part 1's events: Day Closed, Close Reopened, Shift Closed, Shift Close Deleted, Activations Undone (Undo All),
-- Shipment Received, Employee Joined / Left, Problem Report Updated, Theft Report Sent and Close Not Sent (both told
-- by the page). Part 2 (the timed ones) comes later.
-- Existing actions are changed in place by patching their live text (as in 0033-0035); none of these anchors overlap
-- 0033's, so this works before it (prod) and after it (dev).
grant create on schema app, public to smart_scan_api;

create or replace function pg_temp.patch(fn regprocedure, old text, new text, times integer default 1) returns void
language plpgsql as $$
declare def text := pg_get_functiondef(fn); n integer;
begin
  n := (length(def) - length(replace(def, old, ''))) / length(old);
  if (times > 0 and n <> times) or (times = 0 and n < 1) then
    raise exception 'patch %: found % time(s): %', fn, n, left(old, 80);
  end if;
  execute replace(def, old, new);
end $$;

-- ---------- Tables ----------

create table app.notifications (
  id bigint generated always as identity primary key,
  store_id uuid not null references app.stores on delete cascade,
  kind text not null,
  -- Who sees it: 'owner', 'everyone', 'perm:<permission>' (employees with it), 'user:<username in lower case>'.
  audience text[] not null,
  data jsonb not null default '{}',
  by_user uuid,
  created_at timestamptz not null default now()
);
create index notifications_store_time on app.notifications (store_id, created_at desc);

create table app.notification_reads (
  store_id uuid not null,
  notification_id bigint not null references app.notifications on delete cascade,
  user_id uuid not null,
  primary key (notification_id, user_id),
  foreign key (store_id, user_id) references app.store_members on delete cascade
);
create index notification_reads_member on app.notification_reads (store_id, user_id);

create table app.notification_settings (
  store_id uuid not null,
  user_id uuid not null,
  off text[] not null default '{}',
  hide_dollars boolean not null default false,
  quiet_hours boolean not null default true,
  quiet_start smallint not null default 23 check (quiet_start between 0 and 23),
  quiet_end smallint not null default 7 check (quiet_end between 0 and 23),
  updated_at timestamptz not null default now(),
  primary key (store_id, user_id),
  foreign key (store_id, user_id) references app.store_members on delete cascade
);

do $$
declare t text;
begin
  foreach t in array array['notifications', 'notification_reads', 'notification_settings'] loop
    execute format('alter table app.%I enable row level security', t);
    execute format('alter table app.%I force row level security', t);
    execute format('create policy entered_store on app.%I for all to smart_scan_api using (store_id = app.current_store_id())'
      || ' with check (store_id = app.current_store_id())', t);
    execute format('grant select, insert, update, delete on app.%I to smart_scan_api', t);
  end loop;
end $$;

-- ---------- Making one ----------

-- The switch each kind belongs to in Notification Settings.
create function app.notification_setting(kind text) returns text language sql immutable set search_path = '' as $$
  select case
    when kind in ('close_reopened', 'shift_close_deleted', 'undo_all') then 'history'
    when kind in ('employee_joined', 'employee_left') then 'people'
    else kind end
$$;

-- Kinds that come with Pro: never made, listed or offered as a switch in a Basic store.
create function app.notification_is_pro(kind text) returns boolean language sql immutable set search_path = '' as $$
  select app.notification_setting(kind) in ('theft_report_sent', 'ready_to_restock', 'settling')
$$;

-- Adds one to the entered store. data gets 'by' (who did it) when a signed-in person did it, and it's read for them.
create function app.notify(kind text, audience text[], data jsonb default '{}') returns void
language plpgsql set search_path = '' as $$
declare me app.store_members; new_id bigint;
begin
  if app.notification_is_pro(kind) and not app.has_pro(kind) then return; end if;
  select * into me from app.store_members m where m.store_id = app.current_store_id() and m.user_id = app.uid();
  insert into app.notifications (store_id, kind, audience, data, by_user)
  values (app.current_store_id(), kind, audience,
    case when me.username is not null and not data ? 'by' then data || jsonb_build_object('by', me.username) else data end,
    me.user_id)
  returning id into new_id;
  if me.user_id is not null then
    insert into app.notification_reads (store_id, notification_id, user_id) values (app.current_store_id(), new_id, me.user_id);
  end if;
  delete from app.notifications where store_id = app.current_store_id() and created_at < now() - interval '60 days';
end $$;

-- ---------- Seeing them ----------

create function app.notification_visible(n app.notifications, m app.store_members) returns boolean
language sql stable set search_path = '' as $$
  select n.created_at >= now() - interval '60 days'
    and (not app.notification_is_pro(n.kind) or app.has_pro(n.kind))
    and ((m.role = 'owner' and 'owner' = any(n.audience))
      or 'everyone' = any(n.audience)
      or (m.role <> 'owner' and exists (select 1 from unnest(m.permissions) p where 'perm:' || p = any(n.audience)))
      or 'user:' || lower(m.username) = any(n.audience))
$$;

-- As the pages get it: { id, kind, data, date (store's day, YYYY-MM-DD), time, unread }. No dollars for employees.
create function app.notification_json(n app.notifications, m app.store_members) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', n.id, 'kind', n.kind,
    'data', case when m.role = 'owner' then n.data else n.data - 'dollars' end,
    'date', to_char(n.created_at at time zone s.time_zone, 'YYYY-MM-DD'),
    'time', app.time_label(n.created_at),
    'unread', not exists (select 1 from app.notification_reads r where r.notification_id = n.id and r.user_id = m.user_id))
  from app.stores s where s.id = n.store_id
$$;

create function app.notifications_unread(m app.store_members) returns integer language sql stable set search_path = '' as $$
  select count(*)::integer from app.notifications n
  where app.notification_visible(n, m)
    and not exists (select 1 from app.notification_reads r where r.notification_id = n.id and r.user_id = m.user_id)
$$;

-- The list, newest first: { items, unread }.
create function public.list_notifications(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members;
begin
  m := app.enter_store(p_store);
  return jsonb_build_object(
    'items', coalesce((select jsonb_agg(app.notification_json(n, m) order by n.created_at desc, n.id desc)
      from (select * from app.notifications x where app.notification_visible(x, m)
        order by x.created_at desc, x.id desc limit 200) n), '[]'::jsonb),
    'unread', app.notifications_unread(m));
end $$;

-- The bell's count: { unread }.
create function public.notification_count(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members;
begin
  m := app.enter_store(p_store);
  return jsonb_build_object('unread', app.notifications_unread(m));
end $$;

-- req { ids: [..] } or { all: true }: read for this person. { unread }.
create function public.mark_notifications_read(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members; every boolean := coalesce(req -> 'all' = 'true'::jsonb, false);
begin
  m := app.enter_store(p_store);
  if not every and jsonb_typeof(req -> 'ids') is distinct from 'array' then
    perform app.fail('bad_request', 'Pick a notification first.');
  end if;
  insert into app.notification_reads (store_id, notification_id, user_id)
  select p_store, n.id, m.user_id from app.notifications n
  where app.notification_visible(n, m)
    and (every or n.id::text in (select jsonb_array_elements_text(req -> 'ids')))
  on conflict do nothing;
  return jsonb_build_object('unread', app.notifications_unread(m));
end $$;

-- ---------- Settings ----------

-- The switches this person sees, in the screen's order (Trial and Billing: the page shows it only with a plan).
create function app.notification_switches(m app.store_members) returns text[] language sql stable set search_path = '' as $$
  select coalesce(array_agg(k order by i), '{}') from unnest(array[
      'day_closed', 'day_not_closed', 'shift_closed', 'close_not_sent',
      'shipment_received', 'ready_to_restock', 'running_low', 'settling',
      'history', 'theft_report_sent', 'people', 'problem_report',
      'weekly_summary', 'billing']) with ordinality as t(k, i)
  where (not app.notification_is_pro(k) or app.has_pro(k))
    and (m.role = 'owner'
      or k in ('day_not_closed', 'close_not_sent', 'problem_report')
      or (k = 'shipment_received' and 'receive_shipments' = any(m.permissions))
      or (k in ('ready_to_restock', 'running_low') and 'load_packs' = any(m.permissions)))
$$;

create function app.notification_settings_json(m app.store_members) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('switches', to_jsonb(app.notification_switches(m)),
    'off', to_jsonb(coalesce(s.off, '{}')),
    'hideDollars', case when m.role = 'owner' then coalesce(s.hide_dollars, false) end,
    'quietHours', coalesce(s.quiet_hours, true), 'quietStart', coalesce(s.quiet_start, 23), 'quietEnd', coalesce(s.quiet_end, 7)))
  from (select 1) one
  left join app.notification_settings s on s.store_id = m.store_id and s.user_id = m.user_id
$$;

create function public.notification_settings(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members;
begin
  m := app.enter_store(p_store);
  return app.notification_settings_json(m);
end $$;

-- req { off: [switch, ..], hideDollars, quietHours, quietStart, quietEnd } (each optional: left out = unchanged).
create function public.save_notification_settings(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members; cur app.notification_settings; off text[];
begin
  m := app.enter_store(p_store);
  select * into cur from app.notification_settings s where s.store_id = p_store and s.user_id = m.user_id;
  off := coalesce(cur.off, '{}');
  if req ? 'off' then
    if jsonb_typeof(req -> 'off') <> 'array' then perform app.fail('bad_request', 'Unknown notification.'); end if;
    select coalesce(array_agg(distinct x), '{}') into off from jsonb_array_elements_text(req -> 'off') x;
    if not off <@ app.notification_switches(m) then perform app.fail('bad_request', 'Unknown notification.'); end if;
  end if;
  if (req ? 'quietStart' and not app.is_int(app.js_num(req -> 'quietStart')))
    or (req ? 'quietEnd' and not app.is_int(app.js_num(req -> 'quietEnd')))
    or app.js_num(req -> 'quietStart') not between 0 and 23 or app.js_num(req -> 'quietEnd') not between 0 and 23 then
    perform app.fail('bad_request', 'Pick an hour for Quiet Hours.');
  end if;
  insert into app.notification_settings (store_id, user_id, off, hide_dollars, quiet_hours, quiet_start, quiet_end, updated_at)
  values (p_store, m.user_id, off,
    case when req ? 'hideDollars' then req -> 'hideDollars' = 'true'::jsonb else coalesce(cur.hide_dollars, false) end,
    case when req ? 'quietHours' then req -> 'quietHours' = 'true'::jsonb else coalesce(cur.quiet_hours, true) end,
    coalesce(app.js_num(req -> 'quietStart')::smallint, cur.quiet_start, 23),
    coalesce(app.js_num(req -> 'quietEnd')::smallint, cur.quiet_end, 7), now())
  on conflict (store_id, user_id) do update set off = excluded.off, hide_dollars = excluded.hide_dollars,
    quiet_hours = excluded.quiet_hours, quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end,
    updated_at = excluded.updated_at;
  return app.notification_settings_json(m);
end $$;

-- ---------- Told by the page ----------

-- Theft Report: the page calls this when the report is shared or saved. req { packs }.
create function public.theft_report_sent(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform app.enter_store(p_store, '{theft_report}');
  perform app.require_pro('Theft Report');
  perform app.notify('theft_report_sent', '{owner}',
    jsonb_build_object('packs', case when app.is_int(app.js_num(req -> 'packs')) then app.js_num(req -> 'packs') end));
  return '{}'::jsonb;
end $$;

-- A close or shift close the server refused because it was scanned on an earlier day (wrong_day): the page tells the
-- owner and the person whose phone had it. req { date: 'YYYY-MM-DD', shift: true|false }.
create function public.close_not_sent(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members;
begin
  m := app.enter_store(p_store);
  if coalesce(req ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' then perform app.fail('bad_request', 'Pick a day.'); end if;
  perform app.notify('close_not_sent', array['owner', 'user:' || lower(m.username)],
    jsonb_build_object('date', req ->> 'date', 'shift', req -> 'shift' = 'true'::jsonb));
  return '{}'::jsonb;
end $$;

-- ---------- The events, in the actions that make them ----------

select pg_temp.patch('public.submit_close(uuid, jsonb)',
  $x$  insert into app.daily_closes select summary.*;
$x$,
  $x$  insert into app.daily_closes select summary.*;
  perform app.notify('day_closed', '{owner}', jsonb_build_object('date', day, 'tickets', summary.total_tickets,
    'dollars', summary.total_dollars, 'at', app.time_label(summary.closed_at)));
$x$);

select pg_temp.patch('public.reopen_close(uuid, jsonb)',
  $x$  delete from app.daily_closes where close_date = today;
$x$,
  $x$  delete from app.daily_closes where close_date = today;
  perform app.notify('close_reopened', '{owner}', jsonb_build_object('date', today));
$x$);

select pg_temp.patch('public.submit_shift_close(uuid, jsonb)',
  $x$  returning * into shift;
  return app.shift_json(shift, m.role = 'owner');$x$,
  $x$  returning * into shift;
  perform app.notify('shift_closed', '{owner}', jsonb_build_object('who', shift.closed_by, 'at', app.time_label(shift.closed_at),
    'tickets', shift.tickets_sold, 'dollars', shift.dollars_sold));
  return app.shift_json(shift, m.role = 'owner');$x$);

select pg_temp.patch('public.delete_shift_close(uuid, jsonb)',
  $x$  delete from app.shift_closes where id = any(gone);$x$,
  $x$  perform app.notify('shift_close_deleted', '{owner}', (select jsonb_build_object('count', count(*), 'who', min(s.closed_by),
    'date', min(s.shift_date)) from app.shift_closes s where s.id = any(gone)));
  delete from app.shift_closes where id = any(gone);$x$);

select pg_temp.patch('public.undo_activate_several(uuid, jsonb)',
  $x$  return jsonb_build_object('undone', undone);$x$,
  $x$  perform app.notify('undo_all', '{owner}', jsonb_build_object('slots', undone));
  return jsonb_build_object('undone', undone);$x$);

-- Shipment Received: the packs added and their value (price x tickets per pack).
select pg_temp.patch('public.save_back_stock(uuid, jsonb)',
  $x$  return jsonb_build_object('results', results, 'backStock', app.back_stock_json(m.role = 'owner'));$x$,
  $x$  if mode = 'shipment' then
    perform app.notify('shipment_received', '{owner,perm:receive_shipments}', (select jsonb_build_object(
        'packs', coalesce(sum((x.line ->> 'after')::numeric - (x.line ->> 'before')::numeric), 0),
        'dollars', coalesce(sum(((x.line ->> 'after')::numeric - (x.line ->> 'before')::numeric) * gm.tickets_per_pack * gm.price), 0))
      from jsonb_array_elements(results) as x(line) join app.games gm on gm.game_number = x.line ->> 'gameNumber'));
  end if;
  return jsonb_build_object('results', results, 'backStock', app.back_stock_json(m.role = 'owner'));$x$);

select pg_temp.patch('public.leave_store(uuid, jsonb)',
  $x$  delete from app.store_members where store_id = p_store and user_id = me.user_id;$x$,
  $x$  perform app.notify('employee_left', '{owner}', jsonb_build_object('who', me.username));
  delete from app.store_members where store_id = p_store and user_id = me.user_id;$x$);

-- Employee Joined: their first sign-in to the store.
select pg_temp.patch('public.my_stores()',
  $x$    update app.store_members set signed_in_at = now() where store_id = s and user_id = app.uid();$x$,
  $x$    update app.store_members set signed_in_at = now() where store_id = s and user_id = app.uid();
    if exists (select 1 from app.store_members x where x.store_id = s and x.user_id = app.uid() and x.role = 'employee') then
      perform app.notify('employee_joined', '{owner}');
    end if;$x$);

-- Problem Report Updated: to the person who sent it.
select pg_temp.patch('public.service_set_problem_status(uuid, bigint, text, text)',
  $x$  if r.id is null then perform app.fail('no_report', 'No such report in that store.'); end if;$x$,
  $x$  if r.id is null then perform app.fail('no_report', 'No such report in that store.'); end if;
  perform app.notify('problem_report', array['user:' || lower(r.username)], jsonb_build_object('number', r.id, 'status', r.status));$x$);

-- ---------- Owners and grants (like every migration: smart_scan_api owns, signed-in people call public ones) ----------

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('app', 'public') and pg_get_userbyid(p.proowner) = 'postgres' and n.nspname || '.' || p.proname in (
      'app.notification_setting', 'app.notification_is_pro', 'app.notify', 'app.notification_visible',
      'app.notification_json', 'app.notifications_unread', 'app.notification_switches', 'app.notification_settings_json',
      'public.list_notifications', 'public.notification_count', 'public.mark_notifications_read',
      'public.notification_settings', 'public.save_notification_settings', 'public.theft_report_sent',
      'public.close_not_sent')
  loop
    execute format('alter function %s owner to smart_scan_api', f.sig);
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
grant execute on function app.notification_setting(text), app.notification_is_pro(text), app.notify(text, text[], jsonb),
  app.notification_visible(app.notifications, app.store_members), app.notification_json(app.notifications, app.store_members),
  app.notifications_unread(app.store_members), app.notification_switches(app.store_members),
  app.notification_settings_json(app.store_members) to smart_scan_api;
grant execute on function public.list_notifications(uuid, jsonb), public.notification_count(uuid, jsonb),
  public.mark_notifications_read(uuid, jsonb), public.notification_settings(uuid, jsonb),
  public.save_notification_settings(uuid, jsonb), public.theft_report_sent(uuid, jsonb),
  public.close_not_sent(uuid, jsonb) to authenticated;

revoke create on schema app, public from smart_scan_api;
