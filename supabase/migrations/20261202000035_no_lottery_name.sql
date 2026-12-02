-- Owner 2026-12-01 (legal): don't name the state lottery anywhere; say "the lottery". The older migration files had it
-- only in comments and in the retailer number secret's description; their text was changed to match (comments and
-- that one description only). This brings the live functions and the stored descriptions in line with them.
-- Same patch-in-place pattern as 0033 / 0034; the anchors don't overlap 0033's, so the order doesn't matter.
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

select pg_temp.patch('app.slot_json(app.slots, date)',
  'none for a game CA Lottery has ended.',
  'none for a game the lottery has ended.');

select pg_temp.patch('app.save_retailer_number(text)',
  'Smart Scan: the store''''s CA Lottery retailer number',
  'Smart Scan: the store''''s retailer number');

-- Secrets already saved keep their value and name; only the description changes.
do $$
declare s record;
begin
  for s in select id from vault.secrets where description = 'Smart Scan: the store''s CA Lottery retailer number' loop
    perform vault.update_secret(s.id, new_description => 'Smart Scan: the store''s retailer number');
  end loop;
end $$;

revoke create on schema app, public from smart_scan_api;
