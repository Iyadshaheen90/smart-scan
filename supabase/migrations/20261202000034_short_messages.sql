-- Short messages (owner 2026-11-17: what's wrong + what to do, no background or explanations). The pages were
-- shortened in sw v79; the database's own messages waited until Sheets was retired (cutover 2026-11-30), since the
-- parity tests needed both backends to say the same thing. Codes are unchanged: pages read the code, not the text
-- (close.html still strips " Reload Close Day.", which stays).
-- Functions changed in place by patching their live text (as in 0033), so nothing else in them changes:
-- pg_temp.patch fails the migration if an anchor isn't found exactly once. None of these anchors are touched by
-- 0033, so this migration gives the same result before or after it (prod gets this one first: 0033 waits).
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

-- ---------- Activate ----------

select pg_temp.patch('public.activate_pack(uuid, jsonb)',
  'Game %s has older packs in the back (from before pack numbers were kept). Use pack %s anyway?',
  'Game %s has older packs in the back. Use pack %s anyway?');

select pg_temp.patch('public.activate_several(uuid, jsonb)',
  'That''''s more packs than there are slots. Activate at most %s at once.',
  'Activate at most %s packs at once.');
select pg_temp.patch('public.activate_several(uuid, jsonb)',
  'is picked for another pack on the list too. Pick a different slot.',
  'is picked twice. Pick a different slot.');

select pg_temp.patch('public.undo_activation(uuid, jsonb)',
  'Pack %s has been through a close, so it can''''t be undone. Mark it sold out or returned instead.',
  'Pack %s is already in a close. Mark it sold out or returned instead.');

-- ---------- Sold out / returned / full pack sales ----------

select pg_temp.patch('public.undo_end_pack(uuid, jsonb)',
  'No pack was marked sold out or returned in this slot today.',
  'Nothing to undo in this slot today.');
select pg_temp.patch('public.undo_end_pack(uuid, jsonb)',
  'That day''''s close already counted this pack''''s sales, so it can''''t be undone.',
  'Already counted in a close. It can''''t be undone.');

select pg_temp.patch('public.undo_full_pack_sale(uuid, jsonb)',
  'That day''''s close already counted this sale, so it can''''t be undone.',
  'Already counted in a close. It can''''t be undone.');

select pg_temp.patch('public.sell_full_pack(uuid, jsonb)',
  'Scan a ticket from the pack (the game and pack number are needed).',
  'Scan a ticket from the pack.');

-- ---------- Back stock ----------

select pg_temp.patch('public.adjust_back_stock(uuid, jsonb)',
  'Nothing to save: the packs are unchanged.',
  'Nothing changed.');

select pg_temp.patch('public.end_game(uuid, jsonb)',
  ' Remove them first (e.g. returned).',
  ' Remove them first.');

-- ---------- Closes ----------

select pg_temp.patch('public.submit_close(uuid, jsonb)',
  'This close was scanned on %s and couldn''''t be sent that day, so it wasn''''t saved. ',
  'This close from %s wasn''''t saved. ');
select pg_temp.patch('public.submit_close(uuid, jsonb)',
  'Those sales will count in today''''s close. Open Close Day and scan again.',
  'Open Close Day and scan again.');

select pg_temp.patch('public.submit_shift_close(uuid, jsonb)',
  'Today has already been closed, so there''''s no shift left to close.',
  'Today is already closed.');
select pg_temp.patch('public.submit_shift_close(uuid, jsonb)',
  'This shift close was scanned on %s and wasn''''t sent that day, so it wasn''''t saved.',
  'This shift close from %s wasn''''t saved. Scan again.');
select pg_temp.patch('public.submit_shift_close(uuid, jsonb)',
  'You already closed your shift today at %s. ',
  'You closed your shift at %s. ');
select pg_temp.patch('public.submit_shift_close(uuid, jsonb)',
  'Only the owner can delete it so you can close it again.',
  'Ask the owner to delete it to close again.');

select pg_temp.patch('public.reopen_close(uuid, jsonb)',
  'Yesterday was closed on time, so it can''''t be reopened now.',
  'Yesterday was closed on time. It can''''t be reopened.');

-- ---------- Store, layout, reports ----------

select pg_temp.patch('public.set_store_settings(uuid, jsonb)',
  'With those hours, today would be a day that''''s already closed. Change the hours tomorrow, before the first close.',
  'Those hours land on a closed day. Change them tomorrow, before the first close.');

select pg_temp.patch('public.remove_box(uuid, jsonb)', ' Boxes are never renumbered.', '');
select pg_temp.patch('public.remove_slot(uuid, jsonb)', ' Slots are never renumbered.', '');

select pg_temp.patch('public.leave_store(uuid, jsonb)',
  'The owner can''''t leave the store. To close it for good, use Delete Store.',
  'The owner can''''t leave. Use Delete Store instead.');

select pg_temp.patch('public.report_problem(uuid, jsonb)',
  'That''''s a lot of reports in one hour. Wait a bit, then send this one.',
  'Too many reports this hour. Try again later.');

revoke create on schema app, public from smart_scan_api;
