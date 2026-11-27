// The cutover's rollback (docs/cutover.md step 9): a phone that signed in on the database (BACKEND 'supabase') and
// then gets the pages with BACKEND back to 'sheets' must end on the Sheets Sign In, with nothing of the database left
// in use: every page goes to Sign In (the database sign-in has no Sheets token, so Sheets answers unauthorized), Sign In
// is the Sheets one (Username, no Forgot Password, no Database chip, no Use Sheets Again), the database is never
// called again, and signing in on Sheets lands on Home with a Sheets session.
// Both backends are answered here: nothing reaches the real database or Apps Script.
// Run: node test/browser/rollback.js
const assert = require('assert/strict');
const fs = require('fs'); const path = require('path');
const { openApp, sleep } = require('./harness');

const CONFIG = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'config.js'), 'utf8');
assert.match(CONFIG, /const BACKEND = 'sheets';/, 'config.js is on Sheets (the rollback target)');
const DB_CONFIG = CONFIG.replace("const BACKEND = 'sheets';", "const BACKEND = 'supabase';");
const DB_URL = CONFIG.match(/SUPABASE_URL = '([^']+)'/)[1];

// The database is only recorded and refused here; after the rollback nothing may reach it.
const dbRequests = [];
const intercept = async (req) => {
  if (!req.url().startsWith(DB_URL)) return false;
  dbRequests.push(req.url().slice(DB_URL.length));
  await req.respond({ status: 401, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json',
    body: JSON.stringify({ code: '401', message: 'not in this test' }) });
  return true;
};

// Sheets: login gives a Sheets token; any other action without it answers unauthorized, as Auth.js does.
const SHEETS_TOKEN = 'sheets-token';
const sheetsCalls = [];
const handle = async (body) => {
  sheetsCalls.push({ action: body.action, token: body.token });
  if (body.action === 'login') {
    if (body.username !== 'ishaheen' || body.password !== 'Right-Pass1') throw { code: 'bad_login', message: 'Wrong username or password.' };
    return { token: SHEETS_TOKEN, username: 'ishaheen', role: 'owner', permissions: [], expiresAt: '2099-01-01T00:00:00Z' };
  }
  if (body.token !== SHEETS_TOKEN) throw { code: 'unauthorized', message: 'Your session has ended. Please sign in again.' };
  return {};
};

(async () => {
  const app = await openApp({ handle, intercept, configJs: DB_CONFIG, signedIn: false });
  const { page, base } = app;
  try {
    // 1. Dec 1, on the database: the phone holds a database sign-in, its store, the last email and a saved answer.
    await page.goto(base + 'login.html');
    assert.equal(await page.$eval('label[for="username"]', (e) => e.textContent), 'Email or Username', 'on the database first');
    await page.evaluate(() => {
      localStorage.clear();
      localStorage.setItem('smartScanSession', JSON.stringify({ backend: 'supabase', accessToken: 'db-access', refreshToken: 'db-refresh',
        accessExpiresAt: Date.now() + 3600e3, email: 'owner@example.test', storeId: 'store-1', storeName: 'Test Store', storeNumber: '100001',
        username: 'ishaheen', role: 'owner', permissions: [], storeCount: 1, expiresAt: new Date(Date.now() + 12 * 3600e3).toISOString() }));
      localStorage.setItem('smartScanSignInStore', JSON.stringify({ storeId: 'store-1', storeName: 'Test Store', storeNumber: '100001' }));
      localStorage.setItem('smartScanLastEmail', 'owner@example.test');
    });

    // 2. The rollback: the pages come back with BACKEND 'sheets'.
    app.setConfig(null);
    dbRequests.length = 0;
    for (const p of ['index.html', 'slots.html', 'backstock.html', 'close.html', 'more.html']) {
      await page.goto(base + p);
      await page.waitForFunction(() => location.pathname.endsWith('/login.html'), { timeout: 8000 })
        .catch(() => { throw new Error(`${p} did not go to Sign In after the rollback (at ${page.url()})`); });
      console.log(`ok - ${p} goes to Sign In`);
    }
    assert.equal(await page.evaluate(() => localStorage.getItem('smartScanSession')), null, 'the database sign-in is gone');
    assert.ok(sheetsCalls.length > 0 && sheetsCalls.every((c) => c.token !== 'db-access'), 'no database token was sent to Sheets');
    console.log('ok - the database sign-in is dropped and never sent to Sheets');

    // 3. Sign In is the Sheets one.
    await sleep(300);
    const look = await page.evaluate(() => ({
      label: document.querySelector('label[for="username"]').textContent,
      forgot: !document.getElementById('forgotLine').classList.contains('hidden'),
      switchBack: !document.getElementById('switchLine').classList.contains('hidden'),
      chip: Boolean(document.querySelector('.db-chip')),
      filled: document.querySelector('#username').value,
      storeShown: document.querySelector('.auth-brand .sub').textContent.includes('Test Store'),
    }));
    assert.deepEqual(look, { label: 'Username', forgot: false, switchBack: false, chip: false, filled: '', storeShown: false },
      'Sheets Sign In: Username, no Forgot Password / Use Sheets Again / Database chip / database email or store');
    console.log('ok - Sign In is the Sheets one');

    // 4. Signing in on Sheets lands on Home with a Sheets session, and the database is never called.
    await page.type('#username', 'ishaheen');
    await page.type('#password', 'Right-Pass1');
    await Promise.all([page.waitForNavigation({ timeout: 8000 }), page.click('#form button[type="submit"]')]);
    await sleep(800);
    assert.ok(page.url().endsWith('/index.html') || page.url().endsWith('/'), `lands on Home (at ${page.url()})`);
    const session = await page.evaluate(() => JSON.parse(localStorage.getItem('smartScanSession')));
    assert.equal(session.token, SHEETS_TOKEN, 'a Sheets session');
    assert.notEqual(session.backend, 'supabase');
    assert.ok(sheetsCalls.some((c) => c.action !== 'login' && c.token === SHEETS_TOKEN), 'Home asked Sheets');
    assert.equal(await page.$('.db-chip'), null, 'no Database chip on Home');
    assert.deepEqual(dbRequests, [], 'the database was never called after the rollback');
    console.log('ok - signed in on Sheets, Home asks Sheets, the database is never called');
    console.log('\nrollback: all passed');
  } finally {
    await app.close();
  }
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
