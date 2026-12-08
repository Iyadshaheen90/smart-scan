// Choose Who Stays (owner 2026-12-08, migration 0041; database backend, faked): Manage Employees on Basic with 3
// employees on shows the banner + "Employee · Paused"; Choose opens the pop-up with the 2 staying switched on, at
// most 2 can be on, Save sends chooseWhoStays and redraws; an error stays in the pop-up; a Basic trial says "pauses
// after the trial" + "Pauses After Trial"; Pro / 2 employees show nothing; Home's banner (paused; trial ending).
// The database's rules: supabase/tests/choose_who_stays_test.sql.
// Run: node test/browser/choose-who-stays.js   (add a folder path to also save phone-size screenshots there)
const assert = require('assert/strict');
const path = require('path');
const { openApp, sleep } = require('./harness');

const DB = 'https://fake-db.smartscan.test';
const SHOTS = process.argv[2];
const CONFIG = `const SMART_SCAN_API_URL = 'https://script.google.com/never-called';\nconst STORE_NAME = 'Not This Name';\n`
  + `const BACKEND = 'supabase';\nconst SIGN_UP_OPEN = false;\nconst SUPABASE_URL = '${DB}';\nconst SUPABASE_ANON_KEY = 'anon';\n`;
const STORE = 'aaaaaaaa-0000-4000-8000-000000000001';
const soon = (days) => { const d = new Date(Date.now() + days * 86400000); return d.toISOString().slice(0, 10); };
const SUBS = {
  basic: { access: 'basic', status: 'active', plan: 'basic', trialEndsOn: null, renewsOn: soon(20), willRenew: true, source: 'stripe', canBuy: true, employeesOver: 1 },
  trial: { access: 'pro', status: 'trialing', plan: 'basic', trialEndsOn: soon(2), renewsOn: null, willRenew: true, source: 'stripe', canBuy: true, employeesOver: 1 },
  pro: { access: 'pro', status: 'active', plan: 'pro', trialEndsOn: null, renewsOn: soon(20), willRenew: true, source: 'stripe', canBuy: true, employeesOver: 0 },
};
const session = (subscription) => ({ backend: 'supabase', accessToken: 'a', refreshToken: 'r', accessExpiresAt: Date.now() + 3600000,
  email: 'boss@example.test', storeId: STORE, storeName: 'Corner Market', storeNumber: 10021, timeZone: 'America/Los_Angeles',
  dayEndHour: 0, username: 'boss', role: 'owner', permissions: [], storeCount: 1, subscription,
  expiresAt: new Date(Date.now() + 3600000).toISOString() });
const member = (username, more) => ({ username, role: 'employee', active: true, permissions: [], createdDate: '2026-11-01T00:00:00.000Z',
  email: `${username}@example.test`, signedIn: true, paused: false, staysOnBasic: true, ...more });
const OWNER = { ...member('boss'), role: 'owner', paused: false, staysOnBasic: null };

const text = (page, sel) => page.$eval(sel, (e) => e.innerText.replace(/\s+/g, ' ').trim());
const shown = (page, sel) => page.$eval(sel, (e) => !e.closest('.hidden') && e.getClientRects().length > 0).catch(() => false);
const tags = (page) => page.$$eval('.member-card', (cards) => cards.map((c) => `${c.querySelector('.member-who strong').textContent}: ${c.querySelector('.member-top .tag').textContent}`));

(async () => {
  let current = SUBS.basic;
  let users = [];
  let refuse = null;
  const calls = [];
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  const app = await openApp({ signedIn: false, configJs: CONFIG,
    handle: () => { throw new Error('the Apps Script backend was called'); },
    intercept: async (req) => {
      if (!req.url().startsWith(DB)) return false;
      if (req.method() === 'OPTIONS') { await req.respond({ status: 204, headers: cors }); return true; }
      const url = req.url().slice(DB.length);
      const send = (status, data) => req.respond({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(data) });
      const fn = url.slice('/rest/v1/rpc/'.length);
      if (fn === 'choose_who_stays') {
        const body = JSON.parse(req.postData());
        calls.push(body.req);
        if (refuse) { const r = refuse; refuse = null; await send(400, r); return true; }
        const picks = body.req.usernames;
        users = users.map((u) => (u.role === 'employee' && u.active ? { ...u, staysOnBasic: picks.includes(u.username), paused: !picks.includes(u.username) } : u));
        await send(200, users);
      } else if (fn === 'list_users') await send(200, users);
      else if (fn === 'me') await send(200, { username: 'boss', role: 'owner', permissions: [], storeName: 'Corner Market', subscription: current });
      else if (fn === 'owner_home' || fn === 'close_status') await send(200, { subscription: current, today: soon(0) });
      else if (fn === 'my_stores') await send(200, []);
      else await send(200, {});
      return true;
    } });
  const { page, base } = app;
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); };
  const open = async (sub, url) => {
    current = sub;
    await page.goto(base + 'login.html');
    await page.evaluate((s) => localStorage.setItem('smartScanSession', JSON.stringify(s)), session(sub));
    await page.goto(base + url);
    await sleep(400);
  };
  try {
    // ---- Basic, 3 on: cal is paused ----
    users = [OWNER, member('ann'), member('ben'), member('cal', { paused: true, staysOnBasic: false }), member('dee', { active: false, staysOnBasic: null })];
    await open(SUBS.basic, 'users.html');
    assert.equal(await text(page, '#staysBanner'), '1 employee is paused. Basic covers 2. Choose');
    assert.deepEqual(await tags(page), ['boss: Owner', 'ann: Employee', 'ben: Employee', 'cal: Employee · Paused', 'dee: Employee · Inactive']);
    await shot('stays-list');

    // The pop-up: the 3 on, ann + ben switched on, cal can't be added until one is off.
    await page.click('#staysOpen');
    assert.equal(await shown(page, '#staysDialog'), true);
    const rows = () => page.$$eval('#staysList input', (els) => els.map((i) => `${i.value}:${i.checked ? 'on' : 'off'}${i.disabled ? ':locked' : ''}`));
    assert.deepEqual(await rows(), ['ann:on', 'ben:on', 'cal:off:locked']);
    assert.equal(await text(page, '#staysCount'), '2 of 2 chosen');
    await shot('stays-dialog');
    await page.click('#staysList input[value="ben"]');
    assert.deepEqual(await rows(), ['ann:on', 'ben:off', 'cal:off']);
    assert.equal(await text(page, '#staysCount'), '1 of 2 chosen');
    await page.click('#staysList input[value="cal"]');
    // An error stays in the pop-up; the pop-up stays open.
    refuse = { code: 'P0001', message: 'That employee isn\'t on. Refresh and try again.', hint: 'not_found' };
    await page.click('#staysSave');
    await sleep(300);
    assert.equal(await text(page, '#staysMessage'), 'That employee isn\'t on. Refresh and try again.');
    assert.equal(await shown(page, '#staysDialog'), true);
    // Save: ann + cal stay; ben is paused now.
    await page.click('#staysSave');
    await sleep(300);
    assert.deepEqual(calls.splice(0), [{ usernames: ['ann', 'cal'] }, { usernames: ['ann', 'cal'] }], 'the refused try, then the save');
    assert.equal(await shown(page, '#staysDialog'), false);
    assert.equal(await text(page, '#listMessage'), 'Saved.');
    assert.deepEqual(await tags(page), ['boss: Owner', 'ann: Employee', 'ben: Employee · Paused', 'cal: Employee', 'dee: Employee · Inactive']);
    // Cancel keeps nothing.
    await page.click('#staysOpen');
    await page.click('#staysList input[value="ann"]');
    await page.click('#staysCancel');
    assert.equal(calls.length, 0);

    // ---- A Basic trial: nobody paused yet; who will be ----
    users = [OWNER, member('ann'), member('ben'), member('cal', { staysOnBasic: false })];
    await open(SUBS.trial, 'users.html');
    assert.equal(await text(page, '#staysBanner'), 'Basic covers 2 employees. 1 pauses after the trial. Choose');
    assert.deepEqual(await tags(page), ['boss: Owner', 'ann: Employee', 'ben: Employee', 'cal: Pauses After Trial']);
    await shot('stays-trial');

    // ---- Pro, or 2 on: nothing ----
    await open(SUBS.pro, 'users.html');
    assert.equal(await shown(page, '#staysBanner'), false, 'Pro');
    assert.deepEqual(await tags(page), ['boss: Owner', 'ann: Employee', 'ben: Employee', 'cal: Employee']);
    users = [OWNER, member('ann'), member('ben')];
    await open(SUBS.basic, 'users.html');
    assert.equal(await shown(page, '#staysBanner'), false, 'Basic with 2');

    // ---- Home's banner ----
    await open(SUBS.basic, 'index.html');
    assert.equal(await text(page, '#planBanner'), '1 employee is paused. Basic covers 2. Choose');
    assert.equal(await page.$eval('#planBanner a', (a) => a.getAttribute('href')), 'users.html');
    await open({ ...SUBS.basic, employeesOver: 2 }, 'index.html');
    assert.equal(await text(page, '#planBanner'), '2 employees are paused. Basic covers 2. Choose');
    await open(SUBS.trial, 'index.html');
    assert.equal(await text(page, '#planBanner'), 'Basic covers 2 employees. Choose who stays. Choose');
    await open({ ...SUBS.trial, trialEndsOn: soon(6) }, 'index.html');
    assert.equal(await shown(page, '#planBanner'), false, 'a trial with 6 days left asks nothing yet');
    await open({ ...SUBS.basic, employeesOver: 0 }, 'index.html');
    assert.equal(await shown(page, '#planBanner'), false, 'Basic, nobody over');

    console.log('choose who stays: banner, Paused tags, pop-up (2 max, error, save, cancel), Basic trial, Pro / 2 on nothing, Home banner');
  } finally {
    await app.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
