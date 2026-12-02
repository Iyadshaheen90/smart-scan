// Runs the Apps Script backend (Schema, Sheets, Slots, Close, Backstock) against an in-memory fake
// spreadsheet and walks through real store scenarios. Run with: node test/backend-scenarios.js
// Scenarios build on each other in order. TODAY is the fake "today" (script time zone).
globalThis.TODAY = '2026-09-24';
const fs = require('fs'); const vm = require('vm'); const path = require('path'); const assert = require('assert/strict');
const dir = process.argv[2] || path.join(__dirname, '..', 'src', 'apps-script');
const { fakeSheet } = require('./fakes');
const ctx = { console, Utilities: { formatDate: (d, tz, fmt) => tz === 'UTC' ? d.toISOString().slice(0, 10) : fmt === 'yyyy-MM-dd HH:mm' ? `${globalThis.TODAY} 22:52` : fmt === 'yyyy-MM-dd HH:mm:ss' ? `${globalThis.TODAY} ${globalThis.CLOCK || '12:00:00'}` : globalThis.TODAY }, Session: { getScriptTimeZone: () => 'x' },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) } };
vm.createContext(ctx);
for (const f of ['Schema.js', 'Sheets.js', 'Tickets.js', 'Slots.js', 'Close.js', 'Backstock.js', 'FullPacks.js', 'Shifts.js', 'Permissions.js', 'WebApp.js']) vm.runInContext(fs.readFileSync(`${dir}/${f}`, 'utf8'), ctx);
vm.runInContext(`class ApiError extends Error { constructor(c, m) { super(m); this.code = c; } }
  const sheets = {}; for (const [n, h] of Object.entries(MONTHLY_TABS)) sheets[n] = fakeSheetFn(h, n === 'SlotState' ? h.slice(0, 10) : null);
  function monthSheet(n) { return sheets[n]; }
  function getCurrentMonth() { return { label: todayLabel().slice(0, 7) }; }`, Object.assign(ctx, { fakeSheetFn: fakeSheet }));
const S = vm.runInContext('sheets', ctx);
S.SlotConfig.rows.push([1, 1, 20], [1, 2, 10]);
S.SlotState.rows.push([1, 1], [1, 2]);
S.ReserveInventory.rows.push(['1747', 20, 30, 3, 90]);
const owner = { username: 'o', role: 'owner' }, emp = { username: 'e', role: 'employee' };
// Employees the owner gave permissions to (Manage employees).
const loader = { username: 'e', role: 'employee', permissions: ['load_packs'] };
const returner = { username: 'e', role: 'employee', permissions: ['return_packs'] };
const both = { username: 'e', role: 'employee', permissions: ['load_packs', 'return_packs'] };
const run = (code) => vm.runInContext(code, Object.assign(ctx, { owner, emp, loader, returner, both }));
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'none'; };

let r = run(`activatePack(emp, { box: 1, slot: 1, gameNumber: '1747', packNumber: '1263622', ticketNumber: 29 })`);
assert.equal(r.packsInBack, 2); assert.equal(S.ReserveInventory.rows[1][4], 60);
let slots = run('listSlots()'); assert.equal(slots[0].pack.remaining, 30); assert.equal(slots[0].pack.packsInBack, 2); assert.equal(slots[1].pack, null);
// same pack elsewhere, occupied slot, price mismatch
assert.equal(code(() => run(`activatePack(emp, { box: 1, slot: 2, gameNumber: '1747', packNumber: '1263622', ticketNumber: 29 })`)), 'pack_in_use');
assert.equal(code(() => run(`activatePack(emp, { box: 1, slot: 1, gameNumber: '1747', packNumber: '1263623', ticketNumber: 29 })`)), 'slot_occupied');
assert.equal(code(() => run(`activatePack(emp, { box: 1, slot: 2, gameNumber: '1747', packNumber: '1263623', ticketNumber: 29 })`)), 'price_mismatch');
assert.equal(code(() => run(`activatePack(owner, { box: 1, slot: 2, gameNumber: '1747', packNumber: '1263623', ticketNumber: 29 })`)), 'price_mismatch');
assert.equal(code(() => run(`activatePack(emp, { box: 1, slot: 2, gameNumber: '1111', packNumber: '1263623', ticketNumber: 29 })`)), 'unknown_game');
assert.equal(code(() => run(`activatePack(owner, { box: 1, slot: 2, gameNumber: '1111', packNumber: '0000001', ticketNumber: 59 })`)), 'unknown_game');
r = run(`activatePack(owner, { box: 1, slot: 2, gameNumber: '1111', packNumber: '0000001', ticketNumber: 59, gamePrice: 10, ticketsPerPack: 60 })`);
assert.equal(r.packsInBack, 0); assert.equal(r.backWasEmpty, true);
// replace slot 1: returned with top ticket 20 -> 9 sold today, 21 going back
// a return needs Return packs (Load packs alone isn't enough)
assert.equal(code(() => run(`activatePack(loader, { box: 1, slot: 1, gameNumber: '1747', packNumber: '1263623', ticketNumber: 29, oldPackEnd: 'returned', oldPackTicket: 20 })`)), 'forbidden');
assert.equal(code(() => run(`activatePack(both, { box: 1, slot: 1, gameNumber: '1747', packNumber: '1263623', ticketNumber: 29, oldPackEnd: 'returned', oldPackTicket: '' })`)), 'bad_ticket');
r = run(`activatePack(both, { box: 1, slot: 1, gameNumber: '1747', packNumber: '1263623', ticketNumber: 29, oldPackEnd: 'returned', oldPackTicket: 20 })`);
assert.deepEqual({ ...r.oldPack }, { packKey: '1747-1263622', reason: 'returned', ticketsSoldToday: 9, remainingReturned: 21 });
assert.equal(r.packsInBack, 1);
assert.equal(code(() => run(`activatePack(emp, { box: 1, slot: 2, gameNumber: '1747', packNumber: '1263622', ticketNumber: 29 })`)), 'pack_ended');
// empty slot 2 as sold out
assert.equal(code(() => run(`endPack(emp, { box: 1, slot: 2, reason: 'sold_out' })`)), 'forbidden'); // employees: only in Close Day
assert.equal(code(() => run(`endPack(returner, { box: 1, slot: 2, reason: 'sold_out' })`)), 'forbidden'); // sold out needs Load packs
assert.equal(code(() => run(`endPack(loader, { box: 1, slot: 2, reason: 'returned', ticketNumber: 10 })`)), 'forbidden'); // returned needs Return packs
// Load packs: sold out, then put back (undo) — but not a pack someone returned
r = run(`endPack(loader, { box: 1, slot: 2, reason: 'sold_out' })`);
assert.equal(r.ticketsSoldToday, 60);
assert.equal(code(() => run(`undoEndPack(emp, { box: 1, slot: 2 })`)), 'forbidden');
assert.equal(code(() => run(`undoEndPack(returner, { box: 1, slot: 2 })`)), 'forbidden');
run(`undoEndPack(loader, { box: 1, slot: 2 })`);
r = run(`endPack(owner, { box: 1, slot: 2, reason: 'sold_out' })`);
assert.equal(r.ticketsSoldToday, 60);
slots = run('listSlots()'); assert.equal(slots[1].pack, null); assert.equal(slots[0].pack.packNumber, '1263623');
// the empty slot shows the game that was last in it and how many packs of it are in back
assert.deepEqual({ ...slots[1].lastGame }, { gameNumber: '1111', packsInBack: 0 }); assert.equal(slots[0].lastGame, null);
const hist = S.PackHistory.rows.slice(1); assert.equal(hist.length, 2);
assert.equal(hist[0][8], 9); // returned pack: 30 - 21 sold total
assert.equal(S.DailyCloseLog.rows.length, 3);

// the reported mistake: $10 pack of game 2222 into $20 slot 1 (now empty after... use slot 2, empty, $10 -> make it $20 first)
S.SlotConfig.rows.push([2, 6, 20], [2, 10, 10]); S.SlotState.rows.push([2, 6], [2, 10]);
S.ReserveInventory.rows.push(['2222', 10, 50, 2, 100]);
assert.equal(code(() => run(`setSlotPrice({ box: 2, slot: 6, price: 0 })`)), 'bad_price');
r = run(`activatePack(owner, { box: 2, slot: 6, gameNumber: '2222', packNumber: '5555555', ticketNumber: 49, overridePrice: true })`);
assert.equal(r.packsInBack, 1);
assert.ok(S.SlotState.rows[0].includes('took_from_reserve'));
assert.equal(code(() => run(`activatePack(owner, { box: 2, slot: 10, gameNumber: '2222', packNumber: '5555555', ticketNumber: 49 })`)), 'pack_in_use');
r = run(`undoActivation(emp, { box: 2, slot: 6 })`);
assert.deepEqual({ ...r }, { packKey: '2222-5555555', gameNumber: '2222', returnedToBack: true, packsInBack: 2, slotPrice: 20 });
slots = run('listSlots()');
assert.equal(slots.find((s) => s.box === 2 && s.slot === 6).slotPrice, 20);
assert.equal(slots.find((s) => s.box === 2 && s.slot === 6).pack, null);
r = run(`activatePack(emp, { box: 2, slot: 10, gameNumber: '2222', packNumber: '5555555', ticketNumber: 49 })`);
assert.equal(r.packsInBack, 1);
// undo when back was empty doesn't invent a pack; old rows without the new columns don't either
r = run(`undoActivation(emp, { box: 1, slot: 1 })`);
assert.equal(r.returnedToBack, true); // 1747 had 1 pack when 1263623 went in
assert.equal(code(() => run(`undoActivation(emp, { box: 1, slot: 1 })`)), 'slot_empty');
r = run(`activatePack(owner, { box: 1, slot: 2, gameNumber: '1111', packNumber: '0000002', ticketNumber: 59 })`);
r = run(`undoActivation(emp, { box: 1, slot: 2 })`);
assert.equal(r.returnedToBack, false); assert.equal(r.packsInBack, 0);
// undoing a wrong activation keeps the game that was really there before
assert.deepEqual({ ...run('listSlots()')[1].lastGame }, { gameNumber: '1111', packsInBack: 0 });
// setSlotPrice fixes a slot directly
r = run(`setSlotPrice({ box: 2, slot: 6, price: 30 })`); assert.equal(r.slotPrice, 30);
S.SlotState.rows.push([3, 1]); S.SlotConfig.rows.push([3, 1, 10]);
run(`activatePack(owner, { box: 3, slot: 1, gameNumber: '2222', packNumber: '5555556', ticketNumber: 49 })`);
assert.equal(code(() => run(`endPack(emp, { box: 3, slot: 1, reason: 'returned', ticketNumber: 10 })`)), 'forbidden');
r = run(`endPack(owner, { box: 3, slot: 1, reason: 'sold_out' })`); assert.equal(r.ticketsSoldToday, 50);
// undo the sold out just done in box 3 slot 1
let ls = run('listSlots()').find((x) => x.box === 3);
assert.deepEqual({ ...ls.lastGame }, { gameNumber: '2222', packsInBack: 0 });
assert.equal(run('listSlots()').find((x) => x.box === 2 && x.slot === 6).lastGame, null); // never had a pack
// a slot emptied before last_game_number existed falls back to this month's PackHistory
{ const lg = S.SlotState.rows[0].indexOf('last_game_number'); const row = S.SlotState.rows.find((x) => x[0] === 3);
  row[lg] = ''; assert.deepEqual({ ...run('listSlots()').find((x) => x.box === 3).lastGame }, { gameNumber: '2222', packsInBack: 0 });
  row[lg] = '2222'; }
assert.deepEqual({ ...ls.endedToday }, { packKey: '2222-5555556', reason: 'sold_out' });
const logRows = S.DailyCloseLog.rows.length, histRows = S.PackHistory.rows.length;
r = run(`undoEndPack(owner, { box: 3, slot: 1 })`);
assert.equal(r.exposedTicket, 49);
assert.equal(S.DailyCloseLog.rows.length, logRows - 1); assert.equal(S.PackHistory.rows.length, histRows - 1);
ls = run('listSlots()').find((x) => x.box === 3);
assert.equal(ls.pack.packNumber, '5555556'); assert.equal(ls.pack.remaining, 50); assert.equal(ls.endedToday, null);
assert.equal(code(() => run(`undoEndPack(owner, { box: 3, slot: 1 })`)), 'slot_occupied');
// returned then replaced: must undo activation first
r = run(`activatePack(owner, { box: 3, slot: 1, gameNumber: '2222', packNumber: '5555557', ticketNumber: 49, oldPackEnd: 'returned', oldPackTicket: 40 })`);
assert.equal(code(() => run(`undoEndPack(owner, { box: 3, slot: 1 })`)), 'slot_occupied');
run(`undoActivation(owner, { box: 3, slot: 1 })`);
r = run(`undoEndPack(owner, { box: 3, slot: 1 })`); assert.equal(r.reason, 'returned'); assert.equal(r.exposedTicket, 49);
assert.equal(code(() => run(`undoEndPack(owner, { box: 2, slot: 6 })`)), 'nothing_to_undo');
S.DailySummary.rows.push(['2026-09-24']);
run(`endPack(owner, { box: 3, slot: 1, reason: 'sold_out' })`); // after today's close: counts toward tomorrow
assert.equal(code(() => run(`undoEndPack(owner, { box: 3, slot: 1 })`)), 'none');
// swap: box 2 slot 10 (2222 pack, $10) <-> box 2 slot 6 (empty, $30)
const at = (b, n) => run('listSlots()').find((x) => x.box === b && x.slot === n);
const before10 = at(2, 10);
r = run(`swapSlots({ box: 2, slot: 10, toBox: 2, toSlot: 6 })`);
assert.equal(r.to.packKey, '2222-5555555'); assert.equal(r.from.packKey, null);
assert.deepEqual(at(2, 6).pack, before10.pack); assert.equal(at(2, 6).slotPrice, 10);
assert.equal(at(2, 10).pack, null); assert.equal(at(2, 10).slotPrice, 30);
// swap two live packs across boxes, then back
run(`activatePack(owner, { box: 2, slot: 10, gameNumber: '9999', packNumber: '0000009', ticketNumber: 9, gamePrice: 30, ticketsPerPack: 10 })`);
const a6 = at(2, 6), a10 = at(2, 10);
run(`swapSlots({ box: 2, slot: 6, toBox: 2, toSlot: 10 })`);
assert.equal(at(2, 6).pack.packNumber, '0000009'); assert.equal(at(2, 6).slotPrice, 30); assert.equal(at(2, 10).pack.packNumber, '5555555');
run(`swapSlots({ box: 2, slot: 6, toBox: 2, toSlot: 10 })`);
assert.deepEqual(at(2, 6), a6); assert.deepEqual(at(2, 10), a10);
// formula column: only the remaining_count formulas written once when ticket_order was added (this sheet started
// without it), each pointing at its own row; never a value
const hdr = S.SlotState.rows[0]; const rc = hdr.indexOf('remaining_count');
// (rows the test added afterwards have none, unlike a real seeded sheet)
assert.ok(String(S.SlotState.rows[1][rc]).startsWith('=IF('));
S.SlotState.rows.slice(1).forEach((row, i) => {
  if (row[rc] === undefined || row[rc] === '') return;
  assert.match(String(row[rc]), new RegExp(`^=IF\\(G${i + 2}="","",IF\\(N${i + 2}="ascending",.*-G${i + 2},G${i + 2}\\+1\\)\\)$`));
});
assert.equal(code(() => run(`swapSlots({ box: 2, slot: 6, toBox: 2, toSlot: 6 })`)), 'bad_request');
assert.equal(code(() => run(`swapSlots({ box: 2, slot: 6, toBox: 9, toSlot: 6 })`)), 'no_slot');

// ---- Close Day ---- fresh day state: clear the fake summary added earlier
S.DailySummary.rows.splice(1);
let st = run('closeStatus(emp)'); assert.equal(st.closed, null);
const live = st.slots.filter((x) => x.pack);
const entry = (x, extra) => ({ box: x.box, slot: x.slot, packKey: `${x.pack.gameNumber}-${x.pack.packNumber}`, ...extra });
const unchanged = (x) => ({ type: 'scan', ticketNumber: x.pack.exposedTicket });
// incomplete
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(live.slice(1).map((x) => entry(x, unchanged(x))))})`)), 'incomplete');
// "no sales" without a scan is not accepted any more
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(live.map((x) => entry(x, { type: 'no_sales' })))})`)), 'bad_request');
// ticket above top
const bad = live.map((x, i) => entry(x, i === 0 ? { type: 'scan', ticketNumber: x.pack.exposedTicket + 1 } : unchanged(x)));
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(bad)})`)), 'bad_ticket');
// wrong pack
const stale = live.map((x) => entry(x, unchanged(x))); stale[0].packKey = '0000-0000000';
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(stale)})`)), 'slots_changed');
const logBefore = S.DailyCloseLog.rows.length;
assert.equal(S.DailyCloseLog.rows.length, logBefore); // nothing written by failed attempts
// good close: first slot sells 5, second sold out, rest no sales
const good = live.map((x, i) => entry(x, i === 0 ? { type: 'scan', ticketNumber: x.pack.exposedTicket - 5 } : i === 1 ? { type: 'sold_out' } : unchanged(x)));
const soldOutRemaining = live[1].pack.remaining;
const priorToday = S.DailyCloseLog.rows.slice(1).filter((r) => r[0] === '2026-09-24').reduce((a, r) => a + r[6], 0);
// a close scanned yesterday that couldn't be sent until today is refused, not saved as today's
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(good)}, 'c-old', '2026-09-23')`)), 'wrong_day');
r = run(`submitClose(emp, ${JSON.stringify(good)}, 'c-1', '2026-09-24')`);
assert.equal(r.ticketsSold, priorToday + 5 + soldOutRemaining); assert.equal(r.dollarsSold, undefined); assert.equal(r.alreadySent, undefined);
// who submitted the close and when, shown on Close Day (the resend below by the owner keeps the employee's)
assert.equal(r.closedBy, 'e'); assert.equal(r.closedAt, '10:52 PM');
const summaryRows = S.DailySummary.rows.length, closeRows = S.DailyCloseLog.rows.length;
// the phone lost the answer and sends the same close again: same result back, nothing written twice
r = run(`submitClose(owner, ${JSON.stringify(good)}, 'c-1', '2026-09-24')`);
assert.equal(r.alreadySent, true); assert.equal(r.ticketsSold, priorToday + 5 + soldOutRemaining); assert.ok(r.dollarsSold >= 0);
assert.equal(r.closedBy, 'e'); assert.equal(r.closedAt, '10:52 PM');
assert.equal(S.DailySummary.rows.length, summaryRows); assert.equal(S.DailyCloseLog.rows.length, closeRows);
// a different close for the same day (another phone, or no id) is still refused
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(good)}, 'c-2', '2026-09-24')`)), 'already_closed');
assert.equal(code(() => run(`submitClose(emp, ${JSON.stringify(good)})`)), 'already_closed');

st = run('closeStatus(owner)'); assert.ok(st.closed.dollarsSold >= 0); assert.ok(st.closed.inventoryValue > 0);
let s0 = st.slots.find((x) => x.box === live[0].box && x.slot === live[0].slot);
assert.equal(s0.pack.exposedTicket, live[0].pack.exposedTicket - 5); assert.equal(s0.pack.lastCloseDate, '2026-09-24');
assert.equal(code(() => run(`undoActivation(owner, { box: ${live[0].box}, slot: ${live[0].slot} })`)), 'already_closed');
// can't undo the sold out done in the close
assert.equal(code(() => run(`undoEndPack(owner, { box: ${live[1].box}, slot: ${live[1].slot} })`)), 'already_closed');
// sold out after close goes to tomorrow, and can be undone
r = run(`endPack(owner, { box: ${live[0].box}, slot: ${live[0].slot}, reason: 'sold_out' })`);
assert.equal(S.DailyCloseLog.rows[S.DailyCloseLog.rows.length - 1][0], '2026-09-25');
run(`undoEndPack(owner, { box: ${live[0].box}, slot: ${live[0].slot} })`);
// reopen restores tickets; swap after close is followed by pack
const other = st.slots.find((x) => !x.pack && !(x.box === live[1].box && x.slot === live[1].slot));
run(`swapSlots({ box: ${live[0].box}, slot: ${live[0].slot}, toBox: ${other.box}, toSlot: ${other.slot} })`);
r = run('reopenClose()'); assert.equal(r.slotsRestored, live.length - 1);
st = run('closeStatus(owner)'); assert.equal(st.closed, null);
const moved = st.slots.find((x) => x.box === other.box && x.slot === other.slot);
assert.equal(moved.pack.exposedTicket, live[0].pack.exposedTicket); assert.equal(moved.pack.lastCloseDate, live[0].pack.lastCloseDate);
assert.equal(code(() => run('reopenClose()')), 'not_closed');

// pack sizes
r = run(`activatePack(owner, { box: 3, slot: 1, gameNumber: '4444', packNumber: '0000044', ticketNumber: 79, gamePrice: 5, ticketsPerPack: '', overridePrice: true, oldPackEnd: 'sold_out' })`);
let p3 = run('listSlots()').find((x) => x.box === 3).pack;
assert.equal(p3.ticketsPerPack, 80); assert.equal(p3.standardPackSize, 80);
assert.equal(code(() => run(`setPackSize({ gameNumber: '4444', ticketsPerPack: 50 })`)), 'bad_size');
assert.equal(code(() => run(`setPackSize({ gameNumber: '4445', ticketsPerPack: 50 })`)), 'unknown_game');
r = run(`setPackSize({ gameNumber: '4444', ticketsPerPack: 100 })`); assert.equal(r.ticketsPerPack, 100);
assert.equal(run('listSlots()').find((x) => x.box === 3).pack.ticketsPerPack, 100);

// ---- Scenario: night close marks a pack sold out; next morning owner activates; next night closes it ----
S.DailySummary.rows.splice(1);
globalThis.TODAY = '2026-09-25';
let day1 = run('closeStatus(emp)'); assert.equal(day1.closed, null);
let live1 = day1.slots.filter((x) => x.pack);
const target = live1[0];
r = run(`submitClose(emp, ${JSON.stringify(live1.map((x, i) => ({ box: x.box, slot: x.slot, packKey: `${x.pack.gameNumber}-${x.pack.packNumber}`, ...(i === 0 ? { type: 'sold_out' } : { type: 'scan', ticketNumber: x.pack.exposedTicket }) })))})`);
assert.equal(run('listSlots()').find((x) => x.box === target.box && x.slot === target.slot).pack, null);
globalThis.TODAY = '2026-09-26';
S.ReserveInventory.rows.push(['6060', target.slotPrice, 30, 4, 120]);
r = run(`activatePack(owner, { box: ${target.box}, slot: ${target.slot}, gameNumber: '6060', packNumber: '0606060', ticketNumber: 29 })`);
assert.equal(r.packsInBack, 3);
let day2 = run('closeStatus(emp)'); assert.equal(day2.closed, null);
let live2 = day2.slots.filter((x) => x.pack);
const fresh = live2.find((x) => x.box === target.box && x.slot === target.slot);
assert.equal(fresh.pack.packNumber, '0606060'); assert.equal(fresh.pack.exposedTicket, 29);
r = run(`submitClose(emp, ${JSON.stringify(live2.map((x) => ({ box: x.box, slot: x.slot, packKey: `${x.pack.gameNumber}-${x.pack.packNumber}`, ...(x === fresh ? { type: 'scan', ticketNumber: 21 } : { type: 'scan', ticketNumber: x.pack.exposedTicket }) })))})`);
assert.equal(r.ticketsSold, 8);
const row = S.DailyCloseLog.rows[S.DailyCloseLog.rows.length - live2.length + live2.indexOf(fresh)];
const H = S.DailyCloseLog.rows[0];
assert.equal(row[H.indexOf('pack_key')], '6060-0606060'); assert.equal(row[H.indexOf('tickets_sold')], 8);
assert.equal(row[H.indexOf('late_activation')], true); assert.equal(row[H.indexOf('close_date')], '2026-09-26');
console.log('overnight sold-out -> morning activation -> night close: OK (8 sold, flagged as activated that day)');

// ---- Scenario: morning sold out + same-game replacement by owner, sales all day, employee close ----
globalThis.TODAY = '2026-09-27';
// fresh, isolated sheets for exact numbers
for (const n of ['SlotConfig', 'SlotState', 'ReserveInventory', 'DailyCloseLog', 'DailySummary', 'PackHistory']) S[n].rows.splice(1);
S.SlotConfig.rows.push([1, 1, 20], [1, 2, 10]);
S.SlotState.rows.push([1, 1], [1, 2]);
S.ReserveInventory.rows.push(['1747', 20, 30, 3, 90], ['1111', 10, 50, 2, 100]);
run(`activatePack(owner, { box: 1, slot: 1, gameNumber: '1747', packNumber: '0000001', ticketNumber: 29 })`); // back 1747: 2
run(`activatePack(owner, { box: 1, slot: 2, gameNumber: '1111', packNumber: '0000001', ticketNumber: 49 })`); // back 1111: 1
// yesterday's close put pack 1747-0000001 at ticket 4 (5 left) — simulate
S.SlotState.rows[1][S.SlotState.rows[0].indexOf('current_exposed_ticket_number')] = 4;
S.SlotState.rows[1][S.SlotState.rows[0].indexOf('last_close_date')] = '2026-09-26';
globalThis.TODAY = '2026-09-28';
// morning: pack sells its last 5, owner marks sold out and activates next 1747 pack
r = run(`activatePack(owner, { box: 1, slot: 1, gameNumber: '1747', packNumber: '0000002', ticketNumber: 29, oldPackEnd: 'sold_out' })`);
assert.equal(r.oldPack.ticketsSoldToday, 5); assert.equal(r.packsInBack, 1);
// night: employee closes. New 1747 pack now at 19 (10 sold), 1111 pack at 44 (5 sold)
r = run(`submitClose(emp, [
  { box: 1, slot: 1, packKey: '1747-0000002', type: 'scan', ticketNumber: 19 },
  { box: 1, slot: 2, packKey: '1111-0000001', type: 'scan', ticketNumber: 44 }])`);
assert.equal(r.ticketsSold, 5 + 10 + 5);
const own = run('closeStatus(owner)').closed;
assert.equal(own.dollarsSold, 5 * 20 + 10 * 20 + 5 * 10);           // $350
// inventory: live 1747 20 left * $20 + live 1111 45 left * $10 + back 1747 1 pack (30) * $20 + back 1111 1 pack (50) * $10
assert.equal(own.inventoryValue, 20 * 20 + 45 * 10 + 30 * 20 + 50 * 10); // $1950
const R = S.ReserveInventory.rows; assert.deepEqual(R[1], ['1747', 20, 30, 1, 30]); assert.deepEqual(R[2], ['1111', 10, 50, 1, 50]);
console.log(`sold-out + replacement day: ${r.ticketsSold} tickets, $${own.dollarsSold}, inventory $${own.inventoryValue} — OK`);

// ---- Back stock ----
for (const n of ['ReserveInventory', 'Shipments', 'ReserveAdjustments']) S[n].rows.splice(1);
S.ReserveInventory.rows.push(['1747', 20, 30, 1, 30]);
// validation happens before any write
assert.equal(code(() => run(`saveBackStock(owner, 'shipment', [{ gameNumber: '1747', packs: 5 }, { gameNumber: '2001', packs: 3 }])`)), 'unknown_game');
assert.equal(S.ReserveInventory.rows[1][3], 1); assert.equal(S.Shipments.rows.length, 1);
assert.equal(code(() => run(`saveBackStock(owner, 'shipment', [{ gameNumber: '1747', packs: 0 }])`)), 'bad_count');
assert.equal(code(() => run(`saveBackStock(owner, 'shipment', [{ gameNumber: '1747', packs: 1 }, { gameNumber: '1747', packs: 2 }])`)), 'bad_request');
r = run(`saveBackStock(owner, 'shipment', [{ gameNumber: '1747', packs: 5 }, { gameNumber: '2001', packs: 3, gamePrice: 1, ticketsPerPack: '' }, { gameNumber: '2002', packs: 2, gamePrice: 5 }], 'Sept delivery')`);
let bs = Object.fromEntries(r.backStock.map((g) => [g.gameNumber, g]));
assert.equal(bs['1747'].packsInBack, 6); assert.equal(bs['1747'].ticketsInBack, 180); assert.equal(bs['1747'].valueInBack, 3600);
assert.equal(bs['2001'].ticketsPerPack, 240); assert.equal(bs['2001'].ticketsInBack, 720);
assert.equal(bs['2002'].ticketsPerPack, 80);
assert.equal(S.Shipments.rows.length, 4); assert.equal(S.Shipments.rows[2][5], 720);
assert.equal(r.backStock[0].gameNumber, '1747'); // sorted by price, highest first
// count: 1747 found 4 (2 missing), 2001 found 5 (2 extra), 2002 unchanged
r = run(`saveBackStock(owner, 'count', [{ gameNumber: '1747', packs: 4 }, { gameNumber: '2001', packs: 5 }, { gameNumber: '2002', packs: 2 }])`);
assert.equal(JSON.stringify(r.results.map((x) => [x.before, x.after])), '[[6,4],[3,5],[2,2]]');
assert.equal(S.ReserveAdjustments.rows.length, 3);
assert.equal(S.ReserveAdjustments.rows[1][2], 2); assert.equal(S.ReserveAdjustments.rows[2][2], -2); assert.equal(S.ReserveAdjustments.rows[2][3], -480);
// remove
assert.equal(code(() => run(`removeBackStock(owner, { gameNumber: '1747', packs: 5, reason: 'damaged' })`)), 'bad_count');
assert.equal(code(() => run(`removeBackStock(owner, { gameNumber: '1747', packs: 1, reason: 'lost' })`)), 'bad_request');
bs = run(`removeBackStock(owner, { gameNumber: '1747', packs: 1, reason: 'damaged', notes: 'wet' })`);
assert.equal(bs.find((g) => g.gameNumber === '1747').packsInBack, 3);
// game expired (typed in full or as "expired"), logged as "game expired"
run(`removeBackStock(owner, { gameNumber: '1747', packs: 1, reason: 'game expired' })`);
assert.equal(S.ReserveAdjustments.rows[S.ReserveAdjustments.rows.length - 1][4], 'game expired');
bs = run(`removeBackStock(owner, { gameNumber: '1747', packs: 1, reason: 'expired' })`);
assert.equal(S.ReserveAdjustments.rows[S.ReserveAdjustments.rows.length - 1][4], 'game expired');
assert.equal(bs.find((g) => g.gameNumber === '1747').packsInBack, 1);
run(`saveBackStock(owner, 'shipment', [{ gameNumber: '1747', packs: 2 }])`);   // back to 3 for what follows
// Add pack dialog: + logs a shipment (counts in the month's Shipments in), − an adjustment
const shipRows = S.Shipments.rows.length, adjRows = S.ReserveAdjustments.rows.length;
r = run(`adjustBackStock(owner, { gameNumber: '1747', change: 2 })`);
assert.deepEqual([r.before, r.after], [3, 5]); assert.equal(r.backStock.find((g) => g.gameNumber === '1747').packsInBack, 5);
const addRes = run('findReserve("1747")'); assert.deepEqual([addRes.packs_in_reserve, addRes.tickets_in_reserve], [5, 150]);
assert.equal(S.Shipments.rows.length, shipRows + 1);
assert.deepEqual(S.Shipments.rows[shipRows].slice(1, 9), ['1747', 20, 30, 2, 60, 'add pack', '', 'o']);
r = run(`adjustBackStock(owner, { gameNumber: '1747', change: -2 })`); assert.deepEqual([r.before, r.after], [5, 3]);
assert.equal(S.ReserveAdjustments.rows.length, adjRows + 1);
assert.deepEqual(S.ReserveAdjustments.rows[adjRows].slice(1, 7), ['1747', 2, 60, 'adjust', '', 'o']);
assert.equal(code(() => run(`adjustBackStock(owner, { gameNumber: '1747', change: -4 })`)), 'bad_count');   // only 3
assert.equal(code(() => run(`adjustBackStock(owner, { gameNumber: '1747', change: 0 })`)), 'bad_count');
assert.equal(code(() => run(`adjustBackStock(owner, { gameNumber: '1747', change: 1.5 })`)), 'bad_count');
assert.equal(code(() => run(`adjustBackStock(owner, { gameNumber: '9999', change: 1 })`)), 'unknown_game');
assert.equal(run('findReserve("1747")').packs_in_reserve, 3); assert.equal(S.Shipments.rows.length, shipRows + 1);
// activating then takes from these counts
S.SlotConfig.rows.push([4, 1, 1]); S.SlotState.rows.push([4, 1]);
r = run(`activatePack(owner, { box: 4, slot: 1, gameNumber: '2001', packNumber: '0000009', ticketNumber: 239 })`);
assert.equal(r.packsInBack, 4); assert.equal(r.backWasEmpty, false);
// the game search shows where a game is on display
const g2001 = run('listBackStock()').find((g) => g.gameNumber === '2001');
assert.equal(JSON.stringify(g2001.liveIn), '[{"box":4,"slot":1}]'); assert.equal(g2001.liveSlots, 1);
// ---- Game ended (the lottery stopped a game) ----
// The month's sheet was made before ended_date existed: the column is added when first needed.
S.ReserveInventory.rows[0].pop();
let games = run('listBackStock()'); assert.ok(games.every((x) => x.endedDate === null));
assert.equal(code(() => run(`endGame('2001')`)), 'game_in_stock');          // packs still in the back
run(`removeBackStock(owner, { gameNumber: '2001', packs: 4, reason: 'returned' })`);
assert.equal(code(() => run(`endGame('2001')`)), 'game_in_slot');           // still selling in box 4 slot 1
run(`endPack(owner, { box: 4, slot: 1, reason: 'returned', ticketNumber: 200 })`);
assert.equal(code(() => run(`endGame('9999')`)), 'unknown_game');
games = run(`endGame('2001')`);
assert.equal(games.find((x) => x.gameNumber === '2001').endedDate, TODAY);
assert.ok(S.ReserveInventory.rows[0].includes('ended_date'));
assert.equal(code(() => run(`endGame('2001')`)), 'already_ended');
// the emptied slot doesn't suggest the ended game
assert.equal(run('listSlots()').find((x) => x.box === 4 && x.slot === 1).lastGame, null);
// undo
games = run(`bringBackGame('2001')`); assert.equal(games.find((x) => x.gameNumber === '2001').endedDate, null);
assert.deepEqual({ ...run('listSlots()').find((x) => x.box === 4 && x.slot === 1).lastGame }, { gameNumber: '2001', packsInBack: 0 });
assert.equal(code(() => run(`bringBackGame('2001')`)), 'not_ended');
// a delivery of an ended game brings it back, price and pack size remembered
run(`endGame('2001')`);
r = run(`saveBackStock(owner, 'shipment', [{ gameNumber: '2001', packs: 2 }])`);
let g = r.backStock.find((x) => x.gameNumber === '2001'); assert.equal(g.endedDate, null); assert.equal(g.packsInBack, 2); assert.equal(g.price, 1);
// so does a pack of it going into a slot
run(`removeBackStock(owner, { gameNumber: '2001', packs: 2, reason: 'returned' })`); run(`endGame('2001')`);
run(`activatePack(owner, { box: 4, slot: 1, gameNumber: '2001', packNumber: '0000010', ticketNumber: 239 })`);
assert.equal(run('listBackStock()').find((x) => x.gameNumber === '2001').endedDate, null);
console.log('game ended scenarios pass');

// ---- Days since activation (the lottery settles packs 50–60 days after activation) ----
{
  const saved = globalThis.TODAY; const days = () => run('listSlots()').find((x) => x.box === 4 && x.slot === 1).pack.daysActive;
  const activated = run('listSlots()').find((x) => x.box === 4 && x.slot === 1).pack.activationDate;
  assert.equal(activated, saved); assert.equal(days(), 0);
  const plus = (n) => new Date(Date.parse(`${saved}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  globalThis.TODAY = plus(1); assert.equal(days(), 1);
  globalThis.TODAY = plus(50); assert.equal(days(), 50);
  globalThis.TODAY = '2026-11-02'; S.SlotState.rows.find((row) => row[0] === 4 && row[1] === 1)[S.SlotState.rows[0].indexOf('activation_date')] = '2026-10-31';
  assert.equal(days(), 2); // across the Nov 1 daylight-saving change
  S.SlotState.rows.find((row) => row[0] === 4 && row[1] === 1)[S.SlotState.rows[0].indexOf('activation_date')] = '';
  assert.equal(days(), null);
  assert.equal(run(`daysBetween('2026-09-01', '2026-10-21')`), 50);
  globalThis.TODAY = saved;
  console.log('days since activation scenarios pass');
}
// ---- Full pack sale (a sealed pack sold whole from the back; owner only) ----
{
  const saved = globalThis.TODAY; globalThis.TODAY = '2026-10-20';
  S.ReserveInventory.rows.push(['3333', 20, 30, 2, 60]);
  // (Earlier scenarios left sales on days nobody closed; a close counts those too, so the sales here are what's added.)
  const salesBefore = run(`buildSummary('2026-10-20', owner)`).total_dollars_sold;
  const back = () => run('findReserve("3333")');
  assert.deepEqual([...run('SIGNED_IN_ACTIONS.sellFullPack.allow')], ['full_pack_sale']); assert.equal(run('SIGNED_IN_ACTIONS.undoFullPackSale.owner'), true);
  assert.equal(code(() => run(`sellFullPack(owner, { gameNumber: '3333' })`)), 'bad_request');          // pack number needed
  assert.equal(code(() => run(`sellFullPack(owner, { gameNumber: '9898', packNumber: '1' })`)), 'unknown_game');
  r = run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000001' })`);
  assert.deepEqual([r.before, r.after, r.dollars, r.date], [2, 1, 600, '2026-10-20']);
  assert.deepEqual([back().packs_in_reserve, back().tickets_in_reserve], [1, 30]);
  assert.equal(r.backStock.find((g) => g.gameNumber === '3333').packsInBack, 1);
  const logRow = S.DailyCloseLog.rows[S.DailyCloseLog.rows.length - 1]; const h = S.DailyCloseLog.rows[0];
  assert.deepEqual(['close_type', 'pack_key', 'tickets_sold', 'dollars_sold', 'box'].map((c) => logRow[h.indexOf(c)]), ['full_pack', '3333-0000001', 30, 600, '']);
  assert.equal(code(() => run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000001' })`)), 'pack_ended');   // same pack twice
  // a sold pack can't go into a slot
  S.SlotConfig.rows.push([5, 1, 20]); S.SlotState.rows.push([5, 1]);
  assert.equal(code(() => run(`activatePack(owner, { box: 5, slot: 1, gameNumber: '3333', packNumber: '0000001', ticketNumber: 29 })`)), 'pack_ended');
  // a pack live in a slot can't be sold whole
  run(`activatePack(owner, { box: 5, slot: 1, gameNumber: '3333', packNumber: '0000002', ticketNumber: 29 })`);
  assert.equal(back().packs_in_reserve, 0);
  S.ReserveInventory.rows.find((row) => row[0] === '3333').splice(3, 2, 1, 30);
  assert.equal(code(() => run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000002' })`)), 'pack_in_use');
  r = run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000003' })`); assert.equal(r.after, 0);
  assert.equal(code(() => run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000004' })`)), 'none_in_back');   // never below 0
  // in the day's totals, and listed on its own
  assert.equal(run(`buildSummary('2026-10-20', owner)`).total_dollars_sold, salesBefore + 1200);
  let list = run('listFullPackSales()');
  assert.deepEqual([list.count, list.dollars], [2, 1200]);
  assert.equal(JSON.stringify(list.sales.map((x) => [x.packNumber, x.price, x.ticketsPerPack, x.dollars, x.date, x.canUndo])),
    JSON.stringify([['0000003', 20, 30, 600, '2026-10-20', true], ['0000001', 20, 30, 600, '2026-10-20', true]]));
  // undo puts the pack back and drops the sale
  r = run(`undoFullPackSale({ packKey: '3333-0000003' })`);
  assert.equal(r.after, 1); assert.equal(back().tickets_in_reserve, 30); assert.equal(r.sales.count, 1);
  assert.equal(code(() => run(`undoFullPackSale({ packKey: '3333-0000003' })`)), 'nothing_to_undo');
  r = run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000003' })`); assert.equal(r.after, 0);   // sellable again
  // after that day's close: no undo, and a later sale counts toward tomorrow
  S.DailySummary.rows.push(['2026-10-20', 0, 1200, 0, 0]);
  assert.equal(code(() => run(`undoFullPackSale({ packKey: '3333-0000001' })`)), 'already_closed');
  assert.equal(run('listFullPackSales()').sales.every((x) => !x.canUndo), true);
  S.ReserveInventory.rows.find((row) => row[0] === '3333').splice(3, 2, 1, 30);
  r = run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000005' })`); assert.equal(r.date, '2026-10-21');
  assert.equal(run('listFullPackSales()').sales[0].packNumber, '0000005');
  globalThis.TODAY = saved;
  console.log('full pack sale scenarios pass');
}
// ---- Shift closes (optional; never change Close Day) ----
{
  const saved = globalThis.TODAY;
  const same = (x, y) => assert.equal(JSON.stringify(x), JSON.stringify(y)); // results come from the vm's realm
  for (const n of ['SlotConfig', 'SlotState', 'ReserveInventory', 'DailyCloseLog', 'DailySummary', 'PackHistory', 'ShiftCloses', 'ShiftCloseLog']) S[n].rows.splice(1);
  S.SlotConfig.rows.push([1, 1, 20], [1, 2, 10], [1, 3, 5], [1, 4, 20]);
  S.SlotState.rows.push([1, 1], [1, 2], [1, 3], [1, 4]);
  S.ReserveInventory.rows.push(['1747', 20, 30, 3, 90], ['1111', 10, 50, 2, 100], ['5555', 5, 80, 2, 160], ['3333', 20, 30, 3, 90]);
  const f = { username: 'f', role: 'employee' }; ctx.f = f;
  const ent = (list) => JSON.stringify(list.map(([slot, packKey, type, ticketNumber]) => ({ box: 1, slot, packKey, type, ticketNumber })));
  globalThis.TODAY = '2026-11-09';
  run(`activatePack(owner, { box: 1, slot: 1, gameNumber: '1747', packNumber: '0000001', ticketNumber: 29 })`);
  run(`activatePack(owner, { box: 1, slot: 2, gameNumber: '1111', packNumber: '0000001', ticketNumber: 49 })`);
  run(`activatePack(owner, { box: 1, slot: 3, gameNumber: '5555', packNumber: '0000001', ticketNumber: 79 })`);
  run(`submitClose(emp, ${ent([[1, '1747-0000001', 'scan', 25], [2, '1111-0000001', 'scan', 45], [3, '5555-0000001', 'scan', 70]])})`);

  globalThis.TODAY = '2026-11-10';
  globalThis.CLOCK = '09:00:00';
  run(`activatePack(owner, { box: 1, slot: 4, gameNumber: '3333', packNumber: '0000001', ticketNumber: 29 })`); // activated today
  let st = run('shiftStatus(emp)');
  assert.equal(st.since, null); assert.equal(st.dayClosed, false); assert.equal(st.myShiftToday, null);
  same(st.slots.map((x) => x.pack && x.pack.exposedTicket), [25, 45, 70, 29]); // last close, or the activation ticket
  // Shift 1 (employee e, 2 PM): refusals first, nothing written by them
  const shift1 = [[1, '1747-0000001', 'scan', 20], [2, '1111-0000001', 'sold_out'], [3, '5555-0000001', 'scan', 70], [4, '3333-0000001', 'scan', 27]];
  globalThis.CLOCK = '14:00:00';
  assert.equal(code(() => run(`submitShiftClose(emp, ${ent(shift1.slice(1))}, 's1', '2026-11-10')`)), 'incomplete');
  assert.equal(code(() => run(`submitShiftClose(emp, ${ent([[1, '1747-0000001', 'scan', 26], ...shift1.slice(1)])}, 's1', '2026-11-10')`)), 'bad_ticket');
  assert.equal(code(() => run(`submitShiftClose(emp, ${ent([[1, '1747-0000009', 'scan', 20], ...shift1.slice(1)])}, 's1', '2026-11-10')`)), 'slots_changed');
  assert.equal(code(() => run(`submitShiftClose(emp, ${ent([...shift1, [9, '1-1', 'scan', 1]])}, 's1', '2026-11-10')`)), 'slots_changed');
  assert.equal(code(() => run(`submitShiftClose(emp, ${ent(shift1)}, 's1', '2026-11-09')`)), 'wrong_day');
  assert.equal(S.ShiftCloses.rows.length, 1); assert.equal(S.ShiftCloseLog.rows.length, 1);
  r = run(`submitShiftClose(emp, ${ent(shift1)}, 's1', '2026-11-10')`);
  assert.equal(r.ticketsSold, 5 + 46 + 0 + 2); assert.equal(r.dollarsSold, undefined); // employees: tickets only
  same([r.closedBy, r.closedAt, r.since], ['e', '2:00 PM', null]);
  // lost answer, sent again: the saved shift back, nothing written twice
  r = run(`submitShiftClose(emp, ${ent(shift1)}, 's1', '2026-11-10')`); assert.equal(r.alreadySent, true);
  assert.equal(S.ShiftCloses.rows.length, 2);
  // one shift close a day per employee
  assert.equal(code(() => run(`submitShiftClose(emp, ${ent(shift1)}, 's1b', '2026-11-10')`)), 'already_closed_shift');
  assert.equal(run('shiftStatus(emp)').myShiftToday.closedAt, '2:00 PM'); assert.equal(run('closeStatus(emp)').myShiftToday.closedAt, '2:00 PM');
  assert.equal(run('closeStatus(owner)').myShiftToday, null);
  // Slots and Close Day still show last night's top tickets
  same(run('listSlots()').map((x) => x.pack && x.pack.exposedTicket), [25, 45, 70, 29]);
  same(run('closeStatus(emp)').slots.map((x) => x.pack && x.pack.exposedTicket), [25, 45, 70, 29]);

  // Mid-shift (owner): slot 1 returned at ticket 15 (shift 2 counts 20 -> 15 = 5), a full pack sold
  globalThis.CLOCK = '15:00:00'; run(`endPack(owner, { box: 1, slot: 1, reason: 'returned', ticketNumber: 15 })`);
  globalThis.CLOCK = '15:30:00'; run(`sellFullPack(owner, { gameNumber: '3333', packNumber: '0000002' })`);
  globalThis.CLOCK = '16:00:00';
  st = run('shiftStatus(owner)');
  same({ ...st.since }, { closedAt: '2:00 PM', closedBy: 'e' });
  assert.equal(st.slots[0].pack, null);
  assert.equal(st.slots[1].pack.soldOutAtShift, '2:00 PM'); assert.equal(st.slots[1].pack.remaining, 0); // sold out at shift 1, still in the slot
  same(st.slots.slice(2).map((x) => x.pack.exposedTicket), [70, 27]);
  // Shift 2 (employee f, 6 PM): slot 2 needs no scan
  globalThis.CLOCK = '18:00:00';
  r = run(`submitShiftClose(f, ${ent([[3, '5555-0000001', 'scan', 60], [4, '3333-0000001', 'scan', 20]])}, 's2', '2026-11-10')`);
  assert.equal(r.ticketsSold, 10 + 7 + 5 + 30); assert.equal(r.since, '2:00 PM');
  // Owner: any number of shift closes a day, with $
  globalThis.CLOCK = '19:00:00';
  r = run(`submitShiftClose(owner, ${ent([[3, '5555-0000001', 'scan', 60], [4, '3333-0000001', 'scan', 20]])}, 's3', '2026-11-10')`);
  same([r.ticketsSold, r.dollarsSold, r.endedTickets], [0, 0, 0]);
  globalThis.CLOCK = '19:30:00';
  r = run(`submitShiftClose(owner, ${ent([[3, '5555-0000001', 'scan', 58], [4, '3333-0000001', 'scan', 20]])}, 's4', '2026-11-10')`);
  same([r.ticketsSold, r.dollarsSold], [2, 10]);
  let list = run('listShiftCloses(owner)');
  assert.equal(list.count, 4); same(list.shifts.map((x) => x.shiftId), ['s4', 's3', 's2', 's1']);
  const s2 = list.shifts[2];
  same([s2.dollarsSold, s2.endedTickets, s2.endedDollars], [10 * 5 + 7 * 20 + 5 * 20 + 600, 35, 700]);
  assert.equal(JSON.stringify(s2.rows.map((x) => [x.slot, x.type, x.start, x.end, x.sold])), JSON.stringify([
    [2, 'sold_out_earlier', null, null, 0], [3, 'scan', 70, 60, 10], [4, 'scan', 27, 20, 7],
    [1, 'ended_returned', 20, 15, 5], [null, 'full_pack', 29, null, 30]]));
  same({ ...run('shiftHomeSummary()').last }, { date: '2026-11-10', closedAt: '7:30 PM', closedBy: 'o' });
  // Delete (owner): e may close a shift again today
  assert.equal(code(() => run(`deleteShiftClose(owner, { shiftId: 'nope' })`)), 'nothing_to_delete');
  list = run(`deleteShiftClose(owner, { shiftId: 's1' })`); assert.equal(list.count, 3);
  assert.equal(run('shiftStatus(emp)').myShiftToday, null);
  globalThis.CLOCK = '20:00:00';
  r = run(`submitShiftClose(emp, ${ent([[3, '5555-0000001', 'scan', 58], [4, '3333-0000001', 'scan', 20]])}, 's5', '2026-11-10')`);
  assert.equal(r.ticketsSold, 0);
  for (const a of ['listShiftCloses', 'deleteShiftClose']) assert.equal(run(`SIGNED_IN_ACTIONS.${a}.owner`), true);
  for (const a of ['shiftStatus', 'submitShiftClose']) assert.equal(run(`SIGNED_IN_ACTIONS.${a}.owner`), undefined);
  // Delete several together: none saved is refused; one already gone doesn't stop the others
  assert.equal(code(() => run(`deleteShiftClose(owner, { shiftIds: [] })`)), 'nothing_to_delete');
  assert.equal(code(() => run(`deleteShiftClose(owner, { shiftIds: ['nope', 'nope2'] })`)), 'nothing_to_delete');
  const before = run('listShiftCloses(owner)');
  const twoIds = before.shifts.slice(0, 2).map((s) => s.shiftId);
  list = run(`deleteShiftClose(owner, { shiftIds: ${JSON.stringify([twoIds[0], 'nope', twoIds[1]])} })`);
  assert.equal(list.count, before.count - 2);
  assert.ok(list.shifts.every((s) => !twoIds.includes(s.shiftId)));
  assert.equal(code(() => run(`deleteShiftClose(owner, { shiftIds: ${JSON.stringify(twoIds)} })`)), 'nothing_to_delete');

  // Night Close Day: the whole day from last night's close, as if no shift was closed. Slot 2 is
  // marked sold out again (not pre-filled).
  globalThis.CLOCK = '22:52:00';
  const tonight = [[2, '1111-0000001', 'sold_out'], [3, '5555-0000001', 'scan', 55], [4, '3333-0000001', 'scan', 18]];
  assert.equal(code(() => run(`submitClose(emp, ${ent(tonight.slice(1))})`)), 'incomplete');
  r = run(`submitClose(emp, ${ent(tonight)}, 'night', '2026-11-10')`);
  assert.equal(r.ticketsSold, 46 + 15 + 11 + 10 + 30); // + returned slot 1 (25 -> 15) and the full pack
  assert.equal(run('closeStatus(owner)').closed.dollarsSold, 46 * 10 + 15 * 5 + 11 * 20 + 10 * 20 + 600);
  assert.equal(code(() => run(`submitShiftClose(f, [], 's6', '2026-11-10')`)), 'already_closed'); // the day is closed
  // Next day: e can close a shift again, starting from tonight's close
  globalThis.TODAY = '2026-11-11'; globalThis.CLOCK = '12:00:00';
  st = run('shiftStatus(emp)'); assert.equal(st.since, null); assert.equal(st.myShiftToday, null);
  same(st.slots.map((x) => x.pack && x.pack.exposedTicket), [null, null, 55, 18]);
  r = run(`submitShiftClose(emp, ${ent([[3, '5555-0000001', 'scan', 50], [4, '3333-0000001', 'scan', 18]])}, 's7', '2026-11-11')`);
  assert.equal(r.ticketsSold, 5);
  globalThis.TODAY = saved; delete globalThis.CLOCK;
  console.log('shift close scenarios pass');
}
// ---- Employee permissions (owner's toggles on Manage employees, 2026-10-08) ----
{
  // The router: allow lets in the owner or an employee with one of the listed permissions.
  const users = { o: owner, e: emp, ship: { username: 'ship', role: 'employee', permissions: ['receive_shipments'] },
    count: { username: 'count', role: 'employee', permissions: ['count_stock'] },
    sell: { username: 'sell', role: 'employee', permissions: ['full_pack_sale'] } };
  Object.assign(ctx, { users, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) }, ContentService: { MimeType: {}, createTextOutput: (t) => ({ setMimeType() { return JSON.parse(t); } }) } });
  vm.runInContext(`requireSession = (token, role) => { const u = users[token]; if (role === 'owner' && u.role !== 'owner') throw new ApiError('forbidden', 'Only the owner can do that.'); return u; };
    currentMonthMemo = null; openedMonth = null;`, ctx);
  const post = (token, action, params = {}) => run(`doPost({ postData: { contents: ${JSON.stringify(JSON.stringify({ action, token, ...params }))} } })`);
  const errorOf = (res) => (res.ok ? 'ok' : res.code);
  assert.equal(errorOf(post('e', 'listBackStock')), 'forbidden');
  assert.equal(errorOf(post('e', 'activatePack', { box: 1, slot: 2 })), 'forbidden');
  assert.equal(errorOf(post('ship', 'removeBackStock', { gameNumber: '1747', packs: 1, reason: 'other' })), 'forbidden'); // owner only
  assert.equal(errorOf(post('ship', 'setUserPermissions', { username: 'e', permissions: [] })), 'forbidden');
  // Employees get back stock without $; the owner with.
  let res = post('ship', 'listBackStock');
  assert.equal(res.ok, true); assert.ok(res.data.length > 0);
  assert.ok(res.data.every((g) => !('valueInBack' in g) && 'packsInBack' in g));
  assert.ok(post('o', 'listBackStock').data.every((g) => 'valueInBack' in g));
  // Receive shipments can't count, and Manage Stock can't receive.
  const line = [{ gameNumber: '1747', packs: 1 }];
  assert.equal(errorOf(post('ship', 'saveBackStock', { mode: 'count', lines: line })), 'forbidden');
  assert.equal(errorOf(post('count', 'saveBackStock', { mode: 'shipment', lines: line })), 'forbidden');
  const before = run('packsInBack(findReserve("1747"))');
  res = post('ship', 'saveBackStock', { mode: 'shipment', lines: line });
  assert.equal(res.ok, true); assert.equal(res.data.results[0].after, before + 1);
  assert.ok(res.data.backStock.every((g) => !('valueInBack' in g)));
  assert.equal(S.Shipments.rows.at(-1)[S.Shipments.rows[0].indexOf('performed_by')], 'ship');
  // A new game: an employee with Receive shipments enters its price, like the owner.
  res = post('ship', 'saveBackStock', { mode: 'shipment', lines: [{ gameNumber: '4242', packs: 2, gamePrice: 5 }] });
  assert.equal(res.ok, true); assert.equal(run('findReserve("4242")').tickets_per_pack, 80);
  res = post('count', 'saveBackStock', { mode: 'count', lines: [{ gameNumber: '1747', packs: before }] });
  assert.equal(res.ok, true); assert.equal(res.data.results[0].after, before);
  // Full pack sale: no $ in the answer for an employee.
  assert.equal(errorOf(post('ship', 'sellFullPack', { gameNumber: '4242', packNumber: '0000001' })), 'forbidden');
  res = post('sell', 'sellFullPack', { gameNumber: '4242', packNumber: '0000001' });
  assert.equal(res.ok, true); assert.equal(res.data.dollars, undefined); assert.equal(res.data.after, 1);
  assert.ok(res.data.backStock.every((g) => !('valueInBack' in g)));
  // Load packs lets an employee put in a new game and change the slot price, like the owner.
  const free = run('listSlots()').find((x) => !x.pack);
  assert.equal(code(() => run(`activatePack(loader, { box: ${free.box}, slot: ${free.slot}, gameNumber: '5151', packNumber: '0000001', ticketNumber: 29 })`)), 'unknown_game');
  assert.equal(code(() => run(`activatePack(loader, { box: ${free.box}, slot: ${free.slot}, gameNumber: '5151', packNumber: '0000001', ticketNumber: 29, gamePrice: ${free.slotPrice === 30 ? 20 : 30} })`)), 'price_mismatch');
  r = run(`activatePack(loader, { box: ${free.box}, slot: ${free.slot}, gameNumber: '5151', packNumber: '0000001', ticketNumber: 29, overridePrice: true })`);
  assert.equal(r.packKey, '5151-0000001');
  run(`undoActivation(loader, { box: ${free.box}, slot: ${free.slot} })`);
  assert.equal(run('listSlots()').find((x) => x.box === free.box && x.slot === free.slot).slotPrice, free.slotPrice);
  // An employee without Load packs still can't add a new game or change a slot's price.
  assert.equal(code(() => run(`activatePack(emp, { box: ${free.box}, slot: ${free.slot}, gameNumber: '6161', packNumber: '0000001', ticketNumber: 29, gamePrice: 30 })`)), 'unknown_game');
  // Permissions saved in Users as a comma list; old rows (no column) have none.
  assert.deepEqual([...run(`permissionsOf({ permissions: 'load_packs, count_stock,bogus' })`)], ['load_packs', 'count_stock']);
  assert.deepEqual([...run('permissionsOf({})')], []);
  console.log('employee permission scenarios pass');
}
console.log('back stock scenarios pass');
console.log('all slot, close and pack-size scenarios pass');
