-- Notification center, part 2 (owner 2026-12-02; ~/.claude/plans/smart-scan-notifications-design.md "Part 2 timing",
-- "Store hours"): the timed notifications, checked every 5 minutes by pg_cron, and the store's business hours.
-- - Store hours: open and close time for each day of the week (Store Settings, owner). Saved any time (they don't move
--   sales, unlike the business day's end).
-- - Day Not Closed (everyone): a reminder 15 minutes before that day's close time if nobody has closed (no hours set:
--   15 minutes before the business day ends; a day marked closed: none), and once the day is over if it was missed.
-- - Ready to Restock (Pro; owner + Load packs): slots empty 30 minutes whose game has packs in the back, grouped.
-- - Game Running Low (owner + Load packs): a game live in a slot with none in the back; again only after it had stock.
-- - Monday 9 AM, store time: Weekly Summary (owner: last Monday-Sunday) and Settling (Pro, owner: packs live 50+ days).
-- app.notification_marks remembers what was sent, so each goes once. The migration fills it for how things stand now
-- (nothing is sent for them), so the first run doesn't announce every slot and game at once.
-- The job runs as postgres (which bypasses row security) only to list the stores; each store's work runs in
-- app.timed_notifications, owned by smart_scan_api, so row security keeps it to that store like every action.
grant create on schema app, public to smart_scan_api;

-- ---------- Store hours ----------

-- [Sunday .. Saturday] (JavaScript's and Postgres' day numbers): { open: 'HH:MM', close: 'HH:MM' }, or null for a day
-- the store is closed. A close before the open is after midnight. Null for the whole column: not set.
alter table app.stores add column business_hours jsonb;

create function app.valid_hours(h jsonb) returns boolean language sql immutable set search_path = '' as $$
  select jsonb_typeof(h) = 'array' and jsonb_array_length(h) = 7 and not exists (
    select 1 from jsonb_array_elements(h) d
    where jsonb_typeof(d) <> 'null' and (jsonb_typeof(d) <> 'object'
      or coalesce(d ->> 'open', '') !~ '^([01]\d|2[0-3]):(00|15|30|45)$'
      or coalesce(d ->> 'close', '') !~ '^([01]\d|2[0-3]):(00|15|30|45)$'
      or d ->> 'open' = d ->> 'close'))
$$;

create function public.store_hours(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform app.enter_store(p_store, '{owner}');
  return jsonb_build_object('hours', (select s.business_hours from app.stores s where s.id = p_store));
end $$;

-- req { hours: [7 days] } (or null to clear).
create function public.save_store_hours(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare h jsonb := req -> 'hours';
begin
  perform app.enter_store(p_store, '{owner}');
  if jsonb_typeof(h) = 'null' then h := null; end if;
  if h is not null and not app.valid_hours(h) then
    perform app.fail('bad_hours', 'Pick an open and a close time for each open day.');
  end if;
  update app.stores set business_hours = h where id = p_store;
  return jsonb_build_object('hours', h);
end $$;

-- The store's close time for a business day, in store time: that day's close (after midnight when it's before the
-- open); with no hours set, the end of the business day; null when the store is closed that day.
create function app.closing_time(day date) returns timestamp language sql stable set search_path = '' as $$
  select case
    when s.business_hours is null then (day + 1) + make_interval(hours => s.day_end_hour)
    when jsonb_typeof(s.business_hours -> extract(dow from day)::int) <> 'object' then null
    else day + (s.business_hours -> extract(dow from day)::int ->> 'close')::time
      + case when (s.business_hours -> extract(dow from day)::int ->> 'close')::time < (s.business_hours -> extract(dow from day)::int ->> 'open')::time
          then interval '1 day' else interval '0' end
  end
  from app.stores s where s.id = app.current_store_id()
$$;

-- ---------- What was sent ----------

create table app.notification_marks (
  store_id uuid not null references app.stores on delete cascade,
  key text not null,
  at timestamptz not null default now(),
  primary key (store_id, key)
);
alter table app.notification_marks enable row level security;
alter table app.notification_marks force row level security;
create policy entered_store on app.notification_marks for all to smart_scan_api
  using (store_id = app.current_store_id()) with check (store_id = app.current_store_id());
grant select, insert, update, delete on app.notification_marks to smart_scan_api;

-- True the first time a key is marked in the entered store.
create function app.first_mark(k text) returns boolean language plpgsql set search_path = '' as $$
declare added integer;
begin
  insert into app.notification_marks (store_id, key) values (app.current_store_id(), k) on conflict do nothing;
  get diagnostics added = row_count;
  return added = 1;
end $$;

-- ---------- One store's check ----------

-- quiet: only marks what is true now (the migration's first pass), nothing is sent. Returns how many were made.
create function app.timed_notifications(p_store uuid, quiet boolean default false) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  now_l timestamp; today date; y date; close_at timestamp; made integer := 0; slots jsonb := '[]'::jsonb; r record;
  monday date; st app.stores;
begin
  perform set_config('app.store_id', p_store::text, true);
  select * into st from app.stores where id = p_store;
  now_l := app.local_now();
  today := app.today();
  y := today - 1;

  -- Day Not Closed: the reminder, 15 minutes before the close (until the business day ends).
  close_at := app.closing_time(today);
  if close_at is not null and now_l >= close_at - interval '15 minutes'
    and now_l < (today + 1) + make_interval(hours => st.day_end_hour)
    and not exists (select 1 from app.daily_closes where close_date = today)
    and app.first_mark('remind:' || today) and not quiet then
    perform app.notify('day_not_closed', '{everyone}', jsonb_build_object('date', today, 'reminder', true,
      'close', to_char(close_at, 'HH24:MI')));
    made := made + 1;
  end if;
  -- Day Not Closed: yesterday was missed (only a day the store was open, after it was set up).
  if (st.business_hours is null or jsonb_typeof(st.business_hours -> extract(dow from y)::int) = 'object')
    and st.created_at < y and not exists (select 1 from app.daily_closes where close_date = y)
    and app.first_mark('missed:' || y) and not quiet then
    perform app.notify('day_not_closed', '{everyone}', jsonb_build_object('date', y, 'missed', true,
      'until', app.close_yesterday_until_label()));
    made := made + 1;
  end if;

  -- Ready to Restock: empty 30 minutes, packs of its game in the back; one notification for all the new ones.
  if app.has_pro('ready_to_restock') then
    for r in select s.box, s.slot_number, s.last_game_number as game, last.id as pack_id
      from app.slots s
      join app.games g on g.game_number = s.last_game_number and g.ended_on is null
      join lateral (select p.id, p.ended_at from app.packs p where p.box = s.box and p.slot_number = s.slot_number
        and p.ended_at is not null order by p.ended_at desc limit 1) last on true
      where not exists (select 1 from app.packs p where p.status = 'live' and p.box = s.box and p.slot_number = s.slot_number)
        and last.ended_at <= app.now_tz() - interval '30 minutes'
        and app.packs_in_back(s.last_game_number) > 0
      order by s.box, s.slot_number
    loop
      if app.first_mark('restock:' || r.pack_id) then
        slots := slots || jsonb_build_array(jsonb_build_object('box', r.box, 'slot', r.slot_number, 'game', r.game));
      end if;
    end loop;
    if jsonb_array_length(slots) > 0 and not quiet then
      perform app.notify('ready_to_restock', '{owner,perm:load_packs}', jsonb_build_object('slots', slots));
      made := made + 1;
    end if;
  end if;

  -- Game Running Low: live in a slot, none in the back. Armed again once the game has packs in the back (or none live).
  for r in select distinct p.game_number as game from app.packs p join app.games g on g.game_number = p.game_number
    where p.status = 'live' and g.ended_on is null and app.packs_in_back(p.game_number) = 0 order by 1
  loop
    if app.first_mark('low:' || r.game) and not quiet then
      perform app.notify('running_low', '{owner,perm:load_packs}', jsonb_build_object('game', r.game));
      made := made + 1;
    end if;
  end loop;
  delete from app.notification_marks m where m.key like 'low:%' and not exists (
    select 1 from app.packs p join app.games g on g.game_number = p.game_number
    where p.status = 'live' and g.ended_on is null and p.game_number = substr(m.key, 5)
      and app.packs_in_back(p.game_number) = 0);

  -- Monday 9 AM: last week's summary, and Settling.
  if extract(isodow from now_l) = 1 and now_l::time >= '09:00' then
    monday := now_l::date;
    if app.first_mark('week:' || monday) and not quiet then
      perform app.notify('weekly_summary', '{owner}', (select jsonb_build_object('from', monday - 7, 'to', monday - 1,
          'dollars', coalesce(sum(d.total_dollars), 0), 'tickets', coalesce(sum(d.total_tickets), 0), 'closes', count(*),
          'packsSoldOut', (select count(*) from app.packs p where p.status = 'sold_out' and p.ended_on between monday - 7 and monday - 1))
        from app.daily_closes d where d.close_date between monday - 7 and monday - 1));
      made := made + 1;
      if app.has_pro('settling') and exists (select 1 from app.packs p where p.status = 'live' and p.activated_on <= today - 50) then
        perform app.notify('settling', '{owner}', jsonb_build_object('packs',
          (select count(*) from app.packs p where p.status = 'live' and p.activated_on <= today - 50)));
        made := made + 1;
      end if;
    end if;
  end if;

  delete from app.notification_marks m where m.at < now() - interval '90 days' and m.key not like 'low:%';
  return made;
end $$;

-- ---------- Every store, every 5 minutes ----------

-- Lists the stores (as postgres) and checks each; one store's error doesn't stop the others. Test stores are left out.
create function app.run_timed_notifications(quiet boolean default false) returns integer
language plpgsql set search_path = '' as $$
declare sid uuid; made integer := 0;
begin
  for sid in select id from app.stores where not is_test loop
    begin
      made := made + app.timed_notifications(sid, quiet);
    exception when others then
      raise warning 'timed notifications for store %: %', sid, sqlerrm;
    end;
  end loop;
  return made;
end $$;

-- ---------- Owners and grants ----------

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('app', 'public') and pg_get_userbyid(p.proowner) = 'postgres' and n.nspname || '.' || p.proname in (
      'app.valid_hours', 'public.store_hours', 'public.save_store_hours', 'app.closing_time', 'app.first_mark',
      'app.timed_notifications')
  loop
    execute format('alter function %s owner to smart_scan_api', f.sig);
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
  end loop;
end $$;
grant execute on function app.valid_hours(jsonb), app.closing_time(date), app.first_mark(text) to smart_scan_api;
grant execute on function public.store_hours(uuid, jsonb), public.save_store_hours(uuid, jsonb) to authenticated;
-- The job (postgres) calls the per-store check; nobody else does.
revoke execute on function app.run_timed_notifications(boolean) from public, anon, authenticated;
grant execute on function app.timed_notifications(uuid, boolean) to postgres;

revoke create on schema app, public from smart_scan_api;

-- How things stand now is marked, not sent.
select app.run_timed_notifications(true);

-- The job.
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
select cron.schedule('smart-scan-timed-notifications', '*/5 * * * *', 'select app.run_timed_notifications()');
