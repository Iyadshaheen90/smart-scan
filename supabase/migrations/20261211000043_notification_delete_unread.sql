-- Notification center: delete and mark unread (owner 2026-12-11). Swipe left on a notification shows Mark Unread and
-- Delete; Select picks several to delete at once. Deleting is for that person only: everyone else still sees it.
-- - app.notification_hides: what each person deleted. app.notification_visible leaves those out, so the list, the
--   bell's count and Mark All as Read all skip them. The 60-day cleanup takes them with the notification (cascade).
-- - delete_notifications { ids }: deleted for this person. { unread }.
-- - mark_notifications_unread { ids }: unread again for this person. { unread }.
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

-- ---------- Table ----------

create table app.notification_hides (
  store_id uuid not null,
  notification_id bigint not null references app.notifications on delete cascade,
  user_id uuid not null,
  primary key (notification_id, user_id),
  foreign key (store_id, user_id) references app.store_members on delete cascade
);
create index notification_hides_member on app.notification_hides (store_id, user_id);
alter table app.notification_hides enable row level security;
alter table app.notification_hides force row level security;
create policy entered_store on app.notification_hides for all to smart_scan_api
  using (store_id = app.current_store_id()) with check (store_id = app.current_store_id());
grant select, insert, update, delete on app.notification_hides to smart_scan_api;

-- ---------- Deleted ones are no longer visible to that person ----------

select pg_temp.patch('app.notification_visible(app.notifications, app.store_members)',
  $x$    and (not app.notification_is_pro(n.kind) or app.has_pro(n.kind))$x$,
  $x$    and (not app.notification_is_pro(n.kind) or app.has_pro(n.kind))
    and not exists (select 1 from app.notification_hides h where h.notification_id = n.id and h.user_id = m.user_id)$x$);

-- ---------- Actions ----------

-- req { ids: [..] }: deleted for this person only. { unread }.
create function public.delete_notifications(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members;
begin
  m := app.enter_store(p_store);
  if jsonb_typeof(req -> 'ids') is distinct from 'array' or jsonb_array_length(req -> 'ids') = 0 then
    perform app.fail('bad_request', 'Pick a notification first.');
  end if;
  insert into app.notification_hides (store_id, notification_id, user_id)
  select p_store, n.id, m.user_id from app.notifications n
  where app.notification_visible(n, m)
    and n.id::text in (select jsonb_array_elements_text(req -> 'ids'))
  on conflict do nothing;
  return jsonb_build_object('unread', app.notifications_unread(m));
end $$;

-- req { ids: [..] }: unread again for this person. { unread }.
create function public.mark_notifications_unread(p_store uuid, req jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m app.store_members;
begin
  m := app.enter_store(p_store);
  if jsonb_typeof(req -> 'ids') is distinct from 'array' or jsonb_array_length(req -> 'ids') = 0 then
    perform app.fail('bad_request', 'Pick a notification first.');
  end if;
  delete from app.notification_reads r
  where r.store_id = p_store and r.user_id = m.user_id
    and r.notification_id::text in (select jsonb_array_elements_text(req -> 'ids'));
  return jsonb_build_object('unread', app.notifications_unread(m));
end $$;

-- ---------- Owners and grants (like every migration: smart_scan_api owns, signed-in people call public ones) ----------

alter function public.delete_notifications(uuid, jsonb) owner to smart_scan_api;
alter function public.mark_notifications_unread(uuid, jsonb) owner to smart_scan_api;
revoke execute on function public.delete_notifications(uuid, jsonb), public.mark_notifications_unread(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.delete_notifications(uuid, jsonb), public.mark_notifications_unread(uuid, jsonb)
  to authenticated;

revoke create on schema app, public from smart_scan_api;
