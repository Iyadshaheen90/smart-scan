# Smart Scan: tests and deploy

Moved out of CLAUDE.md on 2026-10-29. Pick the tests that cover the change; the full list is below.

```sh
node --test src/*.test.js                 # barcode parsing
node test/backend-scenarios.js            # backend against a fake spreadsheet (store scenarios)
node test/ticket-order-scenarios.js       # ascending/descending per slot: counts, refusals, shifts, returns, undo, swap, Set all
node test/theft-report-scenarios.js       # Theft Report backend: ranges (desc/asc/put in since close/after shift closes, sold out at a shift close, today closed), back stock, no $ for employees, last close
node test/reports-scenarios.js            # Reports tab backend: shipments/returns lines (combined, tags, left out), totals = Months "Shipments in"
node test/new-month-scenarios.js          # Start New Month against fake Drive/Sheets (fakes in test/fakes.js), incl. moveMonthsToFolder + folder fallback
node test/export-scenarios.js             # exportMonth: month list, tabs as rows, dates as text, no Sessions/passwords, owner only; the cutover's lock (setMoved)
node scripts/db-audit.js [--prod]         # who can reach what in the database (owners, search_path, grants, forced row security); after every migration
node test/password-rule.js                # the password rule: api.js, Auth.js and the members Edge Function give the same answer for every sample; Sheets refuses the same password again

npm install                               # once: puppeteer-core, only for the browser tests (needs Google Chrome)
node test/browser/offline-close.js        # Close Day with no connection, lost answer, home resend, refusal
node test/browser/backstock-search.js     # Back Stock list: Backstock|Scan views, camera only on Scan, by price, rows, None in the Back / Order More, Ended, Find a Game filters
node test/browser/auto-scan.js            # Press and Hold | Auto Scan on the slot page and Back Stock Scan: default, hides hold at once, remembered, separate choices
node test/browser/backstock-remove.js     # Manage packs, removing: why step, Back, Cancel, reasons, refusal (real backend code, fake sheet)
node test/browser/backstock-add-pack.js   # Manage packs, adding: + / −, Cancel, Save as shipment (real backend code, fake sheet)
node test/browser/backstock-shipment.js   # Shipment Received list: a pack per scan, 2nd pack, same pack caught, typed = no number, −, new game price chips, Other ($50 typed + size, kept on reload, chip leaves it), Receive bar above tabs, draft, Receive (packNumbers sent, real backend), done card, ended game, refused pack red + tap off, Clear, waits for the lift
node test/browser/backstock-game-ended.js # Game ended / Bring back (real backend code, fake sheet)
node test/browser/slots-days.js           # Slots: days since activation + day-50 mark (owner), none for employees
node test/browser/slots-find.js           # Slots: Find a Slot magnifier: game / pack / game+pack search, all boxes, empty slot by last game, Cancel/Escape, employee no links/no $, hidden with no slots
node test/browser/home.js                 # home for both roles: one request, saved numbers first, tiles, chips, Start month, huge numbers fit
node test/browser/saved-pages.js          # Slots, Settling, Back stock, Months: saved answer first (dimmed, locked), then fresh
node test/browser/close-layout.js         # Close Day: button stays put and progress→button fit on screen through every kind of scan; buzzes
node test/browser/close-replaced-pack.js  # pack sold out mid-day + new game in the same slot, typed 3 digits: shift closes, old-pack draft dropped, every pack logged once (real backend code)
node test/browser/db-report.js            # Report a Problem + Store Info on the dev project: Store ID, field checks, report with screenshot + email text, My Reports owner/employee, status from support, hidden on Sheets
node test/browser/camera-revive.js        # camera un-freezes after Clear all / a pause / being shut off; stays off once closed
node test/browser/backstock-fullpack.js # Full pack sale mode: ?mode=fullpack, pop-up, Sell/Cancel, refusals, draft kept (real backend code)
node test/browser/full-packs.js          # Full pack sales page: totals, cards, Undo, none after close, empty month (real backend code)
node test/browser/home-pill.js            # back pills: Home pill (Slots owner only, Settling, Full pack sales, Shift Closure); every back pill page keeps the user button top right, back label at full size
node test/browser/try-again.js            # Try again on Slots, Back stock, Months when loading fails; Back stock camera starts after
node test/browser/sw-offline.js           # real service worker: every file saved on install; offline Slots shows Try again
node test/browser/sw-cache-first.js       # real service worker: opens with no answer from the server; a deploy downloads as one set (?v=), shows from the next page, old set deleted; back to the front checks
node test/db/run.js                       # database: store separation, sign-in and permission checks (dev project, rolled back)
                                          #   dev holds other test stores: after `reset role` every check must filter `store_id` (RLS is off then)
                                          #   incl. shipment_pack_numbers_test.sql: packs by number, pack_used / pack_twice refusals, all or nothing, activation by number
                                          #   counted_out_packs_test.sql: a pack taken out by a count / Manage Packs − can be activated, sold whole, received again; returned stays refused
                                          #   incl. prod_import_test.sql: import, clear only with the store's name, import again keeping people
for t in test/parity/*.js; do [ $t = test/parity/harness.js ] || node $t; done   # Sheets vs Supabase: identical answers (dev project)
node test/browser/retailer-number.js     # More → Retailer Number (owner only, pop-up, refusals) and the number on the Theft Report (screen, text, PDF; owner + employee)
node test/browser/db-sign-in.js           # pages on BACKEND 'supabase' against a dev test store: email sign-in, Forgot Password, invite → Resend Invite → set password, change password, token renewal, owner sets password / turns off
# supabase/tests/subscriptions_test.sql (node test/db/run.js subscriptions): store_access + margins, Basic / Pro limits, read-only, paused, first answers, new stores
node test/browser/db-sign-in-username.js  # dev, real: email once, username at the remembered store, username + Store ID, 5 wrong → locked 15 min
node test/browser/notifications.js        # notification center (faked database): bell on tab pages / count / 9+ / none on Sheets, list words per kind, groups, unread, Mark All, tap opens, empty, employee no dollars, settings per person, Quiet Hours, swipe (Mark Unread / Mark Read, Delete, put back on a refusal), Select several + Delete
# supabase/tests/timed_notifications_test.sql (node test/db/run.js timed): store hours, close time, reminder, missed, closed Sunday, running low, restock after 30 min, Monday weekly + settling, quiet pass, who sees
# supabase/tests/notifications_test.sql (node test/db/run.js notifications): who sees what, no dollars for employees, read, settings, history events, Employee Left, problem reports to the sender, 60 days, delete + mark unread (per person)
node test/browser/plans-pages.js         # subscriptions step 2 (faked database): Plans, Subscription states, More row, Home banner, Upgrade pop-up owner / employee, nothing without a plan; step 4: Choose refused / checkout → back → refresh, Restore, Manage
node test/billing-state.js                # billing function: RevenueCat's v2 subscriptions → the store's row (real sandbox sample: trial, cancel, paid, billing problem, 48 h margin, expired, source, refunds: refunded + ended = expired at once, goodwill refund unchanged)
# supabase/tests/billing_test.sql (node test/db/run.js billing): plan kept after the end (0042), refund = read-only at once, billing_check owner only, trial once per retailer number (no number, held 30 min, claimed, outlives the store), comp untouched by RevenueCat, none → expired after a plan, billing problem time kept, messages once, private tables
# supabase/tests/billing_recheck_test.sql (node test/db/run.js billing_recheck): nightly re-check due list (trial, ended, billing problem, renewing within 3 days; never later / expired / comp / none), wrong or no key refused, service only, the job queues one request with the key (rolled back, nothing sent)
# supabase/tests/choose_who_stays_test.sql (node test/db/run.js choose_who_stays): Basic pauses beyond 2 (picks first, then longest), Pro / comp / trial / read-only pause nobody, paused refused, owner only, ≤ 2 active, off un-pauses, on still counts, employeesOver
node test/browser/sign-in-username.js     # Sign In page (faked database): one box, Store ID box, remembered store + Change, email path, wrong / locked, Forgot
node test/browser/phone-switch.js         # one phone on the database before the cutover: More Try the Database / Use Sheets Again, Database chip, Sign In way back, pending close refused, cutover forgets it, invite link in a Sheets browser
node test/browser/rollback.js            # cutover rollback: a phone signed in on the database, pages back on BACKEND 'sheets' → every page to the Sheets Sign In, no database token / call, Sheets sign-in lands on Home
node test/browser/many-stores-pages.js    # many stores steps 4-5, the pages, with the database answered in the test (no dev project): chooser after sign-in, switch (pending close blocks it, saved answers + drafts cleared, store remembered), header name link, More rows, Store Settings, Edit Layout, existing-account invite message, Reset Password rule, Leave Store, Delete Store, Delete My Account, a phone whose store went away. Add a folder path to save phone-size screenshots
node test/browser/db-two-stores.js        # the same story for real on dev (database, Auth, members function): needs migration 0029 + members deployed on dev
node test/browser/setup-wizard.js         # setup wizard + Create Account on dev: no-store account → wizard, every step's refusals, Back, draft kept, Create Store, Home under the new name + What to Do First, box buttons for 2 boxes / none for 1, sign-up closed = as before
node scripts/preview-wizard.js            # not a test: the wizard in a browser on dev (fresh no-store account, sign-up open); Ctrl+C removes the account and its stores
node test/browser/activate-several.js     # Activate Several on a dev test store: suggested slots, Sold Out/Returned on a row, game in 2 slots, Pick a Slot, new game + slot price, draft kept, Activate All, Undo All; hidden on Sheets
node test/browser/restock.js             # Ready to Restock on a dev test store: Home card, Slots row, list (oldest by received day, sheets packs by game), slot page oldest card, warned at the scan (newer pack, another game; oldest no warning; Use This Pack Anyway no second ask), Sold Out offers the oldest, Activate Several Use This Pack Anyway; hidden on Sheets
node test/sw-version.js                   # CACHE bumped after any change to a saved file (--update records it); every page/script is in SHELL
node test/browser/settling.js             # Settling: 50+ day packs, order, colors, totals, drop off when ended, owner only
node test/browser/shift-close.js          # Close shift: start tickets, earlier sold out, once a day for employees, no $, Close Day untouched (real backend code)
node test/browser/shifts.js               # Shift Closure report: by day, details, ended packs, Delete, Select several to delete (real backend code)
node test/browser/slot-end-cancel.js      # slot page Sold out / Returned: sold-today numbers before saving, Cancel from every step, nothing saved
node test/browser/ticket-order.js         # Slots arrows, slot page Ticket order, More Set all, Close Day / return refusals (real backend code)
node test/browser/reports.js              # Reports tab: list with numbers, Shipments Received + Returned Packs cards, ‹ Reports pills (real backend code)
node test/browser/theft-report.js         # Theft Report page: choice, tables, Share/copy, PDF (bytes, xref, multi-page), print fallback, Try again, employee without $, no permission → home
node test/browser/month-download.js       # Months on the database backend: Download Month makes the Excel file (tabs, rows, $ format), share or download; no Start
node test/browser/theft-fab.js            # Home's red Theft Report button: owner + employees with the permission, above the tab bar, never hides the last row, opens the report
node test/browser/close-yesterday.js      # Close Yesterday: Home button (employee/owner), Close Day banner, late close + summary, owner reopen, blocked reason, gone at noon (real backend code)
node test/parity/missed-day.js            # missed day + Close Yesterday on Sheets vs Supabase: offered/blocked/refused, totals incl. the missed day's sold outs, reopen, full pack undo
node test/parity/reopen-ended.js          # reopen after a counted pack ended: it keeps its close line (no lost sales); ended, reopened, un-ended, closed twice, reopened
node test/browser/activation-date.js      # slot page Activation Date: owner only, under Pack Size, days follow, year typo refused, none for an empty slot (real backend code)
node test/parity/activation-date.js       # setActivationDate on Sheets vs Supabase: owner only, date checks, days, that night's close unchanged
node test/import-check.js                 # the import end to end: 2 made-up months on Sheets → export → rebuilt months answer the same → rows → dev test store → 23 reads the same
node test/browser/splash.js               # launch screen: letter order + cursor, barcode opens with the beam, waits for Home's numbers, 8 s limit, once per open, Sign In, Home signed out / expired passes on without drawing, small phone, reduced motion
node test/browser/disclaimer.js           # third-party disclaimer: Sign In small print, More → About (owner + employee), no state lottery name in src pages
node test/browser/auth-look.js           # Sign In look, eye on password fields (not a submit), password checklist ticks, Change My Password back to More and saves
node test/browser/more.js                # More tab: profile card, Store/Support/Account groups per role, dividers, version, long names fit
node test/browser/choose-who-stays.js    # Choose Who Stays (faked db): Manage Employees banner, Paused / Pauses After Trial tags, pop-up (2 max, error, save, cancel), Pro / 2 on nothing, Home banner
node test/browser/help.js                # Help & FAQ: faq.js data (3 languages, who, permissions covered, go pages, no $ for employees, data-help sections), owner/employee views, search, languages + RTL, ? buttons + back pill
node test/browser/permissions.js          # employee permissions: Manage employees switches, employee home links, slots/slot page/back stock per permission, no $

npx @google/clasp push -f                 # push backend (clasp isn't installed globally; already logged in)
npx @google/clasp update-deployment AKfycbynoVRwuSj_n5VLMy4R3ZtfaPY4PMIzV0yrjCW-UU8hSlpfBmXhKu4Dy-SzcQ9pXtGJ -d "<what changed>"
git push origin main                      # publishes the pages (GitHub Pages, ~1 min)
```
Browser tests (`test/browser/harness.js`) serve `src/` locally, open pages in headless Chrome at phone size, sign in,
and answer backend calls with a fake (`openApp({ role, handle })`) or with the real `src/apps-script` code on an
in-memory spreadsheet (`backendInVm`). They never touch the live backend. `config.js` is served with `BACKEND` pinned
to `'sheets'` (`SHEETS_CONFIG`), whatever the live app has (the database since 2026-11-30); a test that needs the
database passes `configJs` (`DB_CONFIG`, or its own). A page's own background call to a Pro-only action passes
`api(action, params, { quiet: true })` so a store without Pro gets no Upgrade pop-up (fixed 2026-12-01, `f36e623`). Deploy the backend before the pages when a
page needs a new action. Pages: bump `CACHE` in sw.js + `node test/sw-version.js --update` before every pages push. After deploying, `curl -sL "$URL"` should return `{"ok":true,...,"slots":48}`, and an
unknown-but-registered action should answer `unauthorized` (not `unknown_action`).

**Tapping buttons in browser tests:** a button near the bottom can sit under the fixed tab bar, so a plain
`page.click` may hit a tab (e.g. Stock) instead. Center it first: `tapUseThisNumber` / `typeTop` in harness.js, `tap` in
db-report.js. Close Day typed entry is 3 digits for the slot on the card: use `typeTop(page, 'game-pack-x-ticket')`.
