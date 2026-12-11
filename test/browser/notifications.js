// Notification center, part 1 (database backend, faked): the bell on the tab pages only (count, "9+", none on Sheets),
// the list (Today / Yesterday / Earlier, words per kind, unread dot and bold, All / Unread, Mark All as Read, tapping
// marks it read and opens its page, the empty state, no dollars for an employee), More → Notifications, and
// Notification Settings (the person's switches only, Trial and Billing only with a plan, a switch saves, Hide Dollar
// Amounts only for the owner, Quiet Hours). The database's rules: supabase/tests/notifications_test.sql.
// Run: node test/browser/notifications.js   (add a folder path to also save phone-size screenshots there)
const assert = require('assert/strict');
const path = require('path');
const { openApp, sleep } = require('./harness');

const DB = 'https://fake-db.smartscan.test';
const SHOTS = process.argv[2];
const CONFIG = `const SMART_SCAN_API_URL = 'https://script.google.com/never-called';\nconst STORE_NAME = 'Not This Name';\n`
  + `const BACKEND = 'supabase';\nconst SIGN_UP_OPEN = false;\nconst SUPABASE_URL = '${DB}';\nconst SUPABASE_ANON_KEY = 'anon';\n`;
const STORE = 'aaaaaaaa-0000-4000-8000-000000000001';
// The store's days (America/Los_Angeles), as the pages work them out.
const storeDay = (back) => {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  d.setDate(d.getDate() - back);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const TODAY = storeDay(0);
const session = (role, extra = {}) => ({ backend: 'supabase', accessToken: 'a', refreshToken: 'r', accessExpiresAt: Date.now() + 3600000,
  email: `${role}@example.test`, storeId: STORE, storeName: 'Corner Market', storeNumber: 10021, timeZone: 'America/Los_Angeles',
  dayEndHour: 0, username: role === 'owner' ? 'boss' : 'sam', role, permissions: role === 'owner' ? [] : ['receive_shipments'],
  storeCount: 1, expiresAt: new Date(Date.now() + 3600000).toISOString(), ...extra });

const OWNER_ITEMS = () => [
  { id: 5, kind: 'shipment_received', data: { packs: 12, dollars: 3600, by: 'sam' }, date: TODAY, time: '4:15 PM', unread: true },
  { id: 4, kind: 'shift_closed', data: { who: 'sabas', at: '3:00 PM', tickets: 40, dollars: 642, by: 'sabas' }, date: TODAY, time: '3:02 PM', unread: true },
  { id: 3, kind: 'day_closed', data: { date: storeDay(1), tickets: 300, dollars: 2418, by: 'sam', at: '11:06 PM' }, date: storeDay(1), time: '11:06 PM', unread: false },
  { id: 2, kind: 'close_reopened', data: { date: storeDay(9), by: 'boss' }, date: storeDay(9), time: '10:12 AM', unread: false },
  { id: 1, kind: 'some_future_kind', data: {}, date: storeDay(9), time: '9:00 AM', unread: false },
];
const SETTINGS = {
  owner: { switches: ['day_closed', 'day_not_closed', 'shift_closed', 'close_not_sent', 'shipment_received', 'ready_to_restock',
    'running_low', 'settling', 'history', 'theft_report_sent', 'people', 'problem_report', 'weekly_summary', 'billing'],
  off: [], hideDollars: false, quietHours: true, quietStart: 23, quietEnd: 7 },
  employee: { switches: ['day_not_closed', 'close_not_sent', 'shipment_received', 'problem_report'], off: [], quietHours: true,
    quietStart: 23, quietEnd: 7 },
};

const text = (page, sel) => page.$eval(sel, (e) => e.innerText.replace(/\s+/g, ' ').trim());
const shown = (page, sel) => page.$eval(sel, (e) => !e.closest('.hidden') && e.getClientRects().length > 0).catch(() => false);

(async () => {
  let items = OWNER_ITEMS();
  let unread = 3;
  let settings = null;
  let storeHours = null;
  let failDelete = false;
  const dialogs = [];
  const calls = [];
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  const app = await openApp({ signedIn: false, configJs: CONFIG, onDialog: (d) => { dialogs.push(d.message()); d.accept(); },
    handle: () => { throw new Error('the Apps Script backend was called'); },
    intercept: async (req) => {
      if (!req.url().startsWith(DB)) return false;
      if (req.method() === 'OPTIONS') { await req.respond({ status: 204, headers: cors }); return true; }
      const url = req.url().slice(DB.length);
      const send = (status, data) => req.respond({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(data) });
      const fn = url.slice('/rest/v1/rpc/'.length);
      const body = req.postData() ? JSON.parse(req.postData()) : {};
      calls.push({ fn, req: body.req });
      if (fn === 'notification_count') await send(200, { unread });
      else if (fn === 'list_notifications') await send(200, { items, unread: items.filter((n) => n.unread).length });
      else if (fn === 'mark_notifications_read') {
        items.forEach((n) => { if (body.req.all || body.req.ids.includes(n.id)) n.unread = false; });
        await send(200, { unread: items.filter((n) => n.unread).length });
      } else if (fn === 'mark_notifications_unread') {
        items.forEach((n) => { if (body.req.ids.includes(n.id)) n.unread = true; });
        await send(200, { unread: items.filter((n) => n.unread).length });
      } else if (fn === 'delete_notifications') {
        if (failDelete) { await send(400, { code: 'P0001', hint: 'bad_request', message: 'Pick a notification first.' }); return true; }
        items = items.filter((n) => !body.req.ids.includes(n.id));
        await send(200, { unread: items.filter((n) => n.unread).length });
      } else if (fn === 'notification_settings') await send(200, settings);
      else if (fn === 'save_notification_settings') { settings = { ...settings, ...body.req }; await send(200, settings); }
      else if (fn === 'store_hours') await send(200, { hours: storeHours });
      else if (fn === 'save_store_hours') { storeHours = body.req.hours; await send(200, { hours: storeHours }); }
      else if (fn === 'store_settings') await send(200, { timeZone: 'America/Los_Angeles', dayEndHour: 0, ticketOrder: 'descending' });
      else if (fn === 'my_stores') await send(200, []);
      else await send(200, {});
      return true;
    } });
  const { page, base } = app;
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); };
  const as = async (role, url, extra) => {
    await page.goto(base + 'login.html');
    await page.evaluate((s) => { localStorage.setItem('smartScanSession', JSON.stringify(s)); sessionStorage.clear(); }, session(role, extra));
    await page.goto(base + url);
    await sleep(400);
  };
  try {
    // ---- The bell: on the tab pages, with the count; not with a back pill ----
    await as('owner', 'index.html');
    assert.equal(await shown(page, '#bell'), true, 'bell on Home');
    assert.equal(await text(page, '#bellCount'), '3');
    assert.equal(await page.$eval('#bell', (b) => b.getAttribute('aria-label')), 'Notifications, 3 new');
    const [bell, pill] = await page.$$eval('#bell, .user-button', (els) => els.map((e) => e.getBoundingClientRect().toJSON()));
    assert.ok(bell.right <= pill.left && Math.abs(bell.height - pill.height) <= 2, 'left of the user button, the same height');
    await shot('home-bell');
    unread = 12;
    for (const url of ['reports.html', 'more.html']) {
      await as('owner', url);
      assert.equal(await text(page, '#bellCount'), '9+', `${url}: 9+`);
    }
    assert.equal(await shown(page, 'a.group-row[href="notifications.html"]'), true, 'More → Notifications');
    // Slots: the owner's has a Home back pill (no bell there); an employee's is a tab (bell).
    await as('owner', 'slots.html');
    assert.equal(await page.$('#bell'), null, 'no bell with a back pill');
    await as('employee', 'slots.html');
    assert.equal(await text(page, '#bellCount'), '9+', 'employee Slots: 9+');
    await as('owner', 'restock.html');
    assert.equal(await page.$('#bell'), null, 'no bell with a back pill');
    unread = 0;
    await as('owner', 'index.html');
    assert.equal(await shown(page, '#bellCount'), false, 'no count at 0');
    unread = 3;

    // ---- The list ----
    await as('owner', 'notifications.html');
    const labels = await page.$$eval('.group-label', (els) => els.map((e) => e.textContent));
    assert.deepEqual(labels, ['Today', 'Yesterday', 'Earlier']);
    const rows = await page.$$eval('.notif-row', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(rows.length, 4, 'an unknown kind is skipped');
    assert.match(rows[0], /^Shipment Received 12 packs · \$3,600 · by sam 4:15 PM$/);
    assert.match(rows[1], /^Shift Closed sabas · 3:00 PM · \$642 3:02 PM$/);
    assert.match(rows[2], /^Day Closed \$2,418 · by sam · 11:06 PM 11:06 PM$/);
    assert.match(rows[3], /^Close Reopened [A-Z][a-z]{2} \d{1,2} · by boss [A-Z][a-z]{2} \d{1,2}$/, 'earlier: the day, not the time');
    assert.equal(await page.$$eval('.notif-row.unread', (els) => els.length), 2);
    assert.equal(await page.$$eval('.notif-dot', (els) => els.length), 2);
    assert.equal(await text(page, '#unreadCount'), '2');
    assert.equal(await page.$eval('#markAll', (b) => b.disabled), false);
    assert.equal(await page.$eval('header .gear-link', (a) => a.getAttribute('href')), 'notification-settings.html');
    await shot('list');
    await page.click('[data-filter="unread"]');
    assert.equal(await page.$$eval('.notif-row', (els) => els.length), 2, 'Unread: only the new ones');
    await page.click('#markAll');
    await sleep(300);
    assert.equal(await shown(page, '#empty'), true);
    assert.equal(await text(page, '#emptyText'), 'No unread notifications.');
    assert.equal(await page.$eval('#markAll', (b) => b.disabled), true, 'grey when nothing is unread');
    assert.equal(await shown(page, '#unreadCount'), false);
    await page.click('[data-filter="all"]');
    assert.equal(await page.$$eval('.notif-row.unread', (els) => els.length), 0);

    // Tapping one: marked read, then its page.
    items = OWNER_ITEMS();
    await as('owner', 'notifications.html');
    calls.length = 0;
    await Promise.all([page.waitForNavigation(), page.click('.notif-row[data-id="4"]')]);
    assert.deepEqual(calls.find((c) => c.fn === 'mark_notifications_read').req, { ids: [4] });
    assert.match(page.url(), /shifts\.html$/);

    // ---- Swipe left: Mark Unread / Mark Read (green) and Delete (red) ----
    items = OWNER_ITEMS();
    await as('owner', 'notifications.html');
    const swipe = async (id, by) => {
      const r = await page.$eval(`.notif-row[data-id="${id}"]`, (e) => e.getBoundingClientRect().toJSON());
      const y = r.top + r.height / 2;
      await page.mouse.move(r.right - 30, y);
      await page.mouse.down();
      for (let i = 1; i <= 8; i += 1) await page.mouse.move(r.right - 30 - (by * i) / 8, y + 1);
      await page.mouse.up();
      await sleep(350);
    };
    await swipe(3, 40);
    assert.equal(await page.$eval('.notif-swipe[data-id="3"]', (e) => e.classList.contains('open')), false, 'a short swipe springs back');
    await swipe(3, 150);
    assert.equal(await page.$eval('.notif-swipe[data-id="3"]', (e) => e.classList.contains('open')), true, 'past halfway it stays open');
    assert.equal(await text(page, '.notif-swipe[data-id="3"] .notif-act.read'), 'Mark Unread');
    assert.equal(await text(page, '.notif-swipe[data-id="3"] .notif-act.delete'), 'Delete');
    const colors = await page.$eval('.notif-swipe[data-id="3"]', (w) => ['.notif-act.read', '.notif-act.delete', '.notif-dot']
      .map((sel) => getComputedStyle(document.querySelector(sel))[sel === '.notif-dot' ? 'backgroundColor' : 'backgroundColor']));
    assert.equal(colors[0], 'rgb(47, 158, 103)', 'Mark Unread in the app green');
    assert.equal(colors[1], 'rgb(198, 40, 40)', 'Delete in red');
    assert.equal(page.url().endsWith('notifications.html'), true, 'a swipe never opens the page');
    await shot('swipe');
    // Tapping the open row only closes it.
    await page.click('.notif-row[data-id="3"]');
    await sleep(350);
    assert.equal(await page.$('.notif-swipe.open'), null, 'closed');
    assert.equal(page.url().endsWith('notifications.html'), true);
    // Mark Unread.
    await swipe(3, 150);
    calls.length = 0;
    await page.click('.notif-swipe[data-id="3"] .notif-act.read');
    await sleep(300);
    assert.deepEqual(calls.find((c) => c.fn === 'mark_notifications_unread').req, { ids: [3] });
    assert.equal(await page.$eval('.notif-row[data-id="3"]', (e) => e.classList.contains('unread')), true);
    assert.equal(await text(page, '#unreadCount'), '3');
    // On an unread one it says Mark Read.
    await swipe(3, 150);
    assert.equal(await text(page, '.notif-swipe[data-id="3"] .notif-act.read'), 'Mark Read');
    await page.click('.notif-swipe[data-id="3"] .notif-act.read');
    await sleep(300);
    assert.deepEqual(calls.filter((c) => c.fn === 'mark_notifications_read').pop().req, { ids: [3] });
    assert.equal(await text(page, '#unreadCount'), '2');
    // Delete one.
    await swipe(4, 150);
    calls.length = 0;
    await page.click('.notif-swipe[data-id="4"] .notif-act.delete');
    await sleep(500);
    assert.deepEqual(calls.find((c) => c.fn === 'delete_notifications').req, { ids: [4] });
    assert.equal(await page.$('.notif-row[data-id="4"]'), null, 'gone');
    assert.equal(await page.$$eval('.notif-row', (els) => els.length), 3);
    // The server says no: it comes back, with the message.
    failDelete = true;
    await swipe(5, 150);
    await page.click('.notif-swipe[data-id="5"] .notif-act.delete');
    await sleep(500);
    assert.notEqual(await page.$('.notif-row[data-id="5"]'), null, 'back after a refusal');
    assert.equal(await text(page, '#message'), 'Pick a notification first.');
    failDelete = false;

    // ---- Select: several at once ----
    items = OWNER_ITEMS();
    await as('owner', 'notifications.html');
    assert.equal(await text(page, '#selectToggle'), 'Select');
    await page.click('#selectToggle');
    assert.equal(await shown(page, '#selectBar'), true);
    assert.equal(await shown(page, '.tabbar'), false, 'the bar takes the tab bar\'s place');
    assert.equal(await text(page, '#selectCount'), 'Select Notifications');
    assert.equal(await page.$eval('#selectDelete', (b) => b.disabled), true);
    await page.click('.notif-row[data-id="5"]');
    await page.click('.notif-row[data-id="2"]');
    assert.equal(await text(page, '#selectCount'), '2 Selected');
    assert.equal(page.url().endsWith('notifications.html'), true, 'a tap picks, never opens');
    await shot('select');
    await page.click('#selectToggle');
    assert.equal(await text(page, '#selectCount'), '4 Selected', 'Select All');
    assert.equal(await text(page, '#selectToggle'), 'Deselect All');
    await page.click('#selectToggle');
    assert.equal(await text(page, '#selectCount'), 'Select Notifications');
    await page.click('.notif-row[data-id="5"]');
    await page.click('.notif-row[data-id="3"]');
    calls.length = 0;
    dialogs.length = 0;
    await page.click('#selectDelete');
    await sleep(400);
    assert.deepEqual(dialogs, ['Delete 2 notifications?']);
    assert.deepEqual(calls.find((c) => c.fn === 'delete_notifications').req, { ids: [5, 3] });
    assert.deepEqual(await page.$$eval('.notif-row', (els) => els.map((e) => e.dataset.id)), ['4', '2']);
    assert.equal(await shown(page, '#selectBar'), false, 'back to the tab bar');
    assert.equal(await shown(page, '.tabbar'), true);
    // Cancel leaves everything.
    await page.click('#selectToggle');
    await page.click('.notif-row[data-id="4"]');
    await page.click('#selectCancel');
    assert.equal(await shown(page, '#selectBar'), false);
    assert.equal(await page.$$eval('.notif-row', (els) => els.length), 2);

    // Empty.
    items = [];
    await as('owner', 'notifications.html');
    assert.equal(await shown(page, '#empty'), true);
    assert.equal(await text(page, '#empty'), "You're All Caught Up New notifications show here.");
    await shot('empty');

    // ---- Employee: no dollars (the server takes them out), Shipment opens their back stock page ----
    items = [{ id: 9, kind: 'shipment_received', data: { packs: 1, by: 'sam' }, date: TODAY, time: '4:15 PM', unread: true }];
    await as('employee', 'notifications.html');
    assert.equal(await text(page, '.notif-row'), 'Shipment Received 1 pack · by sam 4:15 PM');
    assert.equal(await page.evaluate(() => document.body.innerText.includes('$')), false, 'no dollar sign for an employee');
    await Promise.all([page.waitForNavigation(), page.click('.notif-row')]);
    assert.match(page.url(), /backstock\.html\?mode=shipment$/);

    // ---- Settings ----
    settings = { ...SETTINGS.owner };
    await as('owner', 'notification-settings.html');
    const groups = await page.$$eval('#groups .group-label', (els) => els.map((e) => e.textContent));
    assert.deepEqual(groups, ['Day', 'Stock', 'Changes and People', 'Summary and Account']);
    assert.equal(await page.$$eval('#groups input.toggle', (els) => els.filter((e) => e.checked).length), 13, 'all on; no Trial and Billing without a plan');
    assert.equal(await page.$('[data-key="billing"]'), null);
    assert.equal(await shown(page, '#hideRow'), true);
    assert.equal(await text(page, '#quietValue'), '11 PM – 7 AM');
    await shot('settings');
    calls.length = 0;
    await page.click('[data-key="day_closed"]');
    await sleep(300);
    assert.deepEqual(calls.find((c) => c.fn === 'save_notification_settings').req, { off: ['day_closed'] });
    assert.equal(await page.$eval('[data-key="day_closed"]', (e) => e.checked), false);
    // Quiet Hours: the pop-up.
    await page.click('#quietRow');
    assert.equal(await shown(page, '#quietDialog'), true);
    await page.select('#quietStart', '22');
    await page.select('#quietEnd', '22');
    await page.click('#quietSave');
    assert.equal(await text(page, '#quietMessage'), 'Pick two different hours.');
    await page.select('#quietEnd', '6');
    await page.click('#quietSave');
    await sleep(300);
    assert.equal(await shown(page, '#quietDialog'), false);
    assert.equal(await text(page, '#quietValue'), '10 PM – 6 AM');
    await page.click('#quietRow');
    await page.click('#quietOn');
    await page.click('#quietSave');
    await sleep(300);
    assert.equal(await text(page, '#quietValue'), 'Off');
    // With a plan: Trial and Billing shows.
    await as('owner', 'notification-settings.html', { subscription: { access: 'pro', status: 'comp' } });
    assert.notEqual(await page.$('[data-key="billing"]'), null);
    // An employee: only their switches, no Hide Dollar Amounts.
    settings = { ...SETTINGS.employee };
    await as('employee', 'notification-settings.html');
    assert.deepEqual(await page.$$eval('#groups input.toggle', (els) => els.map((e) => e.dataset.key)),
      ['day_not_closed', 'close_not_sent', 'shipment_received', 'problem_report']);
    assert.equal(await shown(page, '#hideRow'), false);
    assert.equal(await page.evaluate(() => document.body.innerText.includes('value')), false, 'Packs, not Packs and value');

    // ---- Part 2's kinds (timed) ----
    items = [
      { id: 21, kind: 'day_not_closed', data: { date: TODAY, reminder: true, close: '22:45' }, date: TODAY, time: '10:30 PM', unread: true },
      { id: 20, kind: 'ready_to_restock', data: { slots: [{ box: 1, slot: 4, game: '1747' }, { box: 1, slot: 9, game: '2222' }, { box: 2, slot: 17, game: '1747' }] },
        date: TODAY, time: '9:42 PM', unread: true },
      { id: 19, kind: 'running_low', data: { game: '1747' }, date: TODAY, time: '6:30 PM', unread: false },
      { id: 18, kind: 'day_not_closed', data: { date: storeDay(2), missed: true, until: '12:00 PM' }, date: storeDay(1), time: '12:05 AM', unread: false },
      { id: 17, kind: 'weekly_summary', data: { from: storeDay(9), to: storeDay(3), dollars: 15880, tickets: 900, closes: 7, packsSoldOut: 41 },
        date: storeDay(2), time: '9:05 AM', unread: false },
      { id: 16, kind: 'settling', data: { packs: 4 }, date: storeDay(2), time: '9:05 AM', unread: false },
    ];
    await as('owner', 'notifications.html');
    const timed = await page.$$eval('.notif-row', (els) => els.map((e) => e.querySelector('.row-title').textContent + ' | ' + e.querySelector('.row-sub').textContent));
    assert.equal(timed[0], 'Day Not Closed | Close Day before 10:45 PM.');
    assert.equal(timed[1], '3 Slots Ready to Restock | Box 1 · Slots 4, 9 · Box 2 · Slot 17');
    assert.equal(timed[2], 'Game 1747 Running Low | None in the back. Order more.');
    assert.match(timed[3], /^Day Not Closed \| [A-Z][a-z]{2} \d{1,2} wasn't closed\. Close it by 12:00 PM\.$/);
    assert.match(timed[4], /^Weekly Summary \| [A-Z][a-z]{2} \d{1,2} – [A-Z][a-z]{2} \d{1,2} · \$15,880 · 41 packs sold out$/);
    assert.equal(timed[5], 'Settling | 4 packs live 50+ days');
    await shot('timed');
    await Promise.all([page.waitForNavigation(), page.click('.notif-row[data-id="18"]')]);
    assert.match(page.url(), /close\.html\?yesterday=1$/, 'missed: Close Yesterday');

    // ---- Store Settings → Business Hours ----
    await as('owner', 'store-settings.html');
    const hourRows = () => page.$$eval('#hoursList .group-row', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
    assert.deepEqual(await hourRows(), ['Sunday Not Set', 'Monday Not Set', 'Tuesday Not Set', 'Wednesday Not Set',
      'Thursday Not Set', 'Friday Not Set', 'Saturday Not Set']);
    await page.click('#hoursList [data-day="1"]');
    assert.equal(await text(page, '#dayTitle'), 'Monday');
    assert.equal(await page.$eval('#dayAll', (e) => e.checked), true, 'not set yet: every day');
    await page.select('#dayOpens', '09:00');
    await page.select('#dayCloses', '23:00');
    await page.click('#daySave');
    await sleep(300);
    assert.equal(storeHours.length, 7);
    assert.deepEqual(storeHours[3], { open: '09:00', close: '23:00' });
    assert.equal((await hourRows())[1], 'Monday 9 AM – 11 PM');
    // Sunday closed, only Sunday.
    await page.click('#hoursList [data-day="0"]');
    assert.equal(await page.$eval('#dayAll', (e) => e.checked), false);
    await page.click('#dayOpen');
    await page.click('#daySave');
    await sleep(300);
    assert.equal(storeHours[0], null);
    assert.deepEqual(storeHours[6], { open: '09:00', close: '23:00' });
    assert.deepEqual((await hourRows()).slice(0, 2), ['Sunday Closed', 'Monday 9 AM – 11 PM']);
    // Open and close the same: refused on the page.
    await page.click('#hoursList [data-day="2"]');
    await page.select('#dayCloses', '09:00');
    await page.click('#daySave');
    assert.equal(await text(page, '#dayMessage'), 'Pick a close time after the open time.');
    await page.click('#dayCancel');
    await shot('store-hours');

    // ---- Sheets: no bell ----
    await app.setConfig(null);
    await page.goto(base + 'login.html');
    await page.evaluate((s) => localStorage.setItem('smartScanSession', JSON.stringify(s)),
      { token: 't', username: 'boss', role: 'owner', permissions: [], expiresAt: new Date(Date.now() + 3600000).toISOString() });
    await page.goto(base + 'index.html');
    await sleep(300);
    assert.equal(await page.$('#bell'), null, 'no bell on Sheets');
    console.log('notifications: bell, list, read, empty, employee, settings, quiet hours, timed kinds, store hours, Sheets');
  } finally {
    await app.close();
  }
})().catch((err) => { console.error(err); process.exit(1); });
