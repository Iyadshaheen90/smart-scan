# Smart Scan

Scratcher ticket tracking for Route 66 Liquor (a third-party tool, not tied to any lottery).
Phone-first web app: static pages on GitHub Pages, data in the Supabase database
(`smart-scan-prod`) since the cutover on 2026-11-30 (`BACKEND = 'supabase'`). The old
Apps Script + Google Sheets backend is locked as a read-only archive (`unlock` +
`BACKEND = 'sheets'` is the rollback, see docs/cutover.md).

- Live app: https://iyadshaheen90.github.io/smart-scan/src/index.html (Pages serves the repo root, so pages live under `/src/`)
- Backend URL: `SMART_SCAN_API_URL` in `src/config.js` (one Web App deployment, updated in place so the URL never changes)
- Control spreadsheet (script is bound to it): `1vw4smk5W-bxgatatQzb71rE0tbOLe9g0Ed88Nyn1PZA`
- Progress and what's next: the plan file `~/.claude/plans/smart-scan-plan-sorted-nebula.md`, section
  "▶ PROGRESS — pick up here". Read it first. Older history: `smart-scan-plan-archive.md`; original design and the
  multi-store FUTURE plan: `smart-scan-plan-reference.md` (same folder). Open those only when needed.
- Designs for after the cutover (same folder, private on purpose: prices and business rules):
  `smart-scan-subscriptions-design.md` (plans, trial, read-only) and `smart-scan-multi-store-design.md` (setup wizard,
  several stores, sign-in by username, other states' tickets). All owner decisions in both are made.
  `smart-scan-startup-readiness.md`: running it as a business, with a checklist per stage (read when planning one).
  `smart-scan-notifications-design.md`: push notifications + the in-app notification center (all decided, screens
  approved 2026-11-20 incl. bell, list, settings, More row, Quiet Hours on; center after Dec 1, push with the store apps).
- Many stores, build steps 1-5 are live (migrations 0028-0030). Closed behind `SIGN_UP_OPEN = false` in `config.js`:
  `signup.html`, `setup.html` (setup wizard), Set Up Another Store, Leave / Delete (`delete.html`). Open on the
  database: Your Stores / switching (`stores.html`, only shows on 2+ stores), Store Settings, Edit Layout (a price per
  new slot), inviting an existing account, the Reset Password rule. Try the closed parts on dev with
  `node scripts/preview-wizard.js`. What's built and what's left: `docs/supabase.md` ("Many stores").
- Ready to Restock (Pro, database only, migration 0031, live): `restock.html`, Home card, Slots row, the oldest pack
  on the slot page, a warning right at the scan for another game or a newer pack (`#scanWarn`; Activate Several
  shows Use This Pack Anyway). Pro features check `app.has_pro` (= migration 0033's `store_access()` is pro; dev + prod). Details: `docs/supabase.md`, `docs/business-rules.md`.
- **Subscriptions (LIVE on prod, buying closed; migrations 0033, 0038-0042, `billing` Edge Function, sw v92):**
  read-only is in `app.lock_store()` (saves a read-only store must still allow use `app.lock_store_any()`); pages
  show only with `subscription` in the session: `plans.html`, `subscription.html`, Upgrade to Pro pop-up
  (`showPlanPopup`; background Pro calls pass `{ quiet: true }`), Home `#planBanner`. Website buying = Stripe via
  RevenueCat; nightly re-check (pg_cron → `billing` recheck); Choose Who Stays in Manage Employees (Basic: employees
  beyond 2 paused, worked out live); refunded + ended = read-only at once (**to refund in Stripe: refund AND cancel
  now**). Route 66 Liquor = comp. Prod has no payment keys / live prices yet: **next = real payments** once the owner
  picks the name + sales tax (steps in docs/supabase.md "Subscriptions step 3-4"). docs/code-map.md for pages.
- **Find a Slot (live, pages only):** a quiet floating magnifier on Slots opens a full-screen search of the loaded
  slots by game or pack number (every box, tickets left as of the last close). docs/code-map.md `slots.html`.
- **Sign in by username (live, migration 0032 + `signin` Edge Function):** one "Email or Username" box; the phone
  remembers its store (`smartScanSignInStore`), a new phone asks for the Store ID; 5 wrong tries → 15 minutes.
  Details: docs/supabase.md "Sign in by username".
- **Notification center part 1 (migration 0036 + `notifications.html`, `notification-settings.html`, bell in nav.js):**
  database only. Part 2 (migration 0037): business hours in Store Settings + timed ones by a pg_cron job every 5 min.
  Swipe left on a row: Mark Unread (green) / Delete (red); Select picks several to delete (migration 0043, sw v93).
  Deleting is per person (`app.notification_hides`).
  Details: docs/supabase.md "Notification center", docs/code-map.md `notifications.html`.
- **In-store demo** (owner 2026-11-20; build after Dec 1): `~/.claude/plans/smart-scan-demo-design.md`. Printable
  made-up barcodes: `node scripts/demo-cards.js` (PDF to the Desktop; every barcode read back first).

## Details live in docs/ (read only the one the task needs)

| File | Read it when |
|---|---|
| `docs/business-rules.md` | changing counting, sales, days, months, roles/permissions, inventory, scanning, or mistake recovery (undo) |
| `docs/code-map.md` | changing a page or backend file: what each one does, UI look, saved answers, Help & FAQ, back pills, conventions |
| `docs/supabase.md` | database, sign-in, emails, the import, or porting a backend action to the database |
| `docs/testing.md` | choosing which tests to run (full list with what each covers) |
| `docs/cutover.md` | any Dec 1 cutover work: the checklist, the gaps found, go / no-go and rollback |
| `docs/db-review-2026-11.md` | fixing a finding from the 2026-11-12 database review, or reviewing the database again |

**Keep this file small (under ~10 KB).** New details go in the matching docs file, not here. Only a new standing rule
that applies to almost every change belongs below.

## Layout

- `src/` frontend, plain HTML + JS, no build. `api.js` = `api(action, params, opts)` + session; `nav.js` header/tab bar;
  `style.css` shared tokens; `sw.js` cache-first service worker; `faq.js` Help & FAQ text (en/es/ar).
- `src/apps-script/` backend (one global scope, pushed with clasp). `WebApp.js` router (`owner: true` / `allow: [...]`).
- `supabase/` migrations, functions and tests for the database version. `test/` backend scenarios, `test/browser/`
  headless Chrome page tests, `test/parity/` Sheets vs Supabase.
- Route 66 Liquor has 2 boxes × 24 slots, but pages never assume a layout or a store name: box buttons come from the
  store's slots (`drawBoxSwitch`), the name from the session (`storeName()`), the day from `storeToday()`.
  Ticket order per slot (descending/ascending): all math goes through `Tickets.js` and api.js's
  copy, never a hard-coded "+ 1".

## Standing rules (owner's)

- **Design:** every UI change like a senior UI designer: clean, clutter free, modern, professional, user friendly.
  Decide hierarchy and grouping first; check a phone-size screenshot. Always dark; tokens in `style.css`.
- **Alerts and error messages are short (owner 2026-11-17):** say what's wrong and what to do, nothing else
  ("Wrong Game" / "This slot is game 1747. Use pack 1747-0000004."). No background, counts or explanations.
  Pages follow it (sw v79); the database's own messages too (migration 0034). Parity tests match refusals by code.
- **Numbers are never cut off:** `fit` on the box + `fitText`/`fitNumbers` (nav.js); grids use `minmax(0, 1fr)`.
- **Wording:** Title Case for titles, buttons, labels, tabs, chips; sentences stay sentence case.
- **Back pills only through the header** (`data-back` / `data-back-label`); the user button (one letter, owner 2026-12-04) always stays top right.
- **Third-party tool:** never claim lottery approval; no game names, lottery logos or ticket pictures anywhere; screens
  say "the lottery", never the state lottery's name (owner 2026-12-01, legal; not even in code comments).
- **Employees never see dollars** (server strips them; pages hide them; also in Help & FAQ).
- **Every action needs a way back** (the owner tests by making mistakes). See "Mistake recovery" in business-rules.
- **Help & FAQ:** when a feature, button name or rule changes, update its answer in `faq.js` in all three languages.
- **Database move:** every new or changed backend action, field, permission or rule is ported to Supabase (with a
  parity test) or added to the migration plan's "Added during the move" list, and the owner is told.
- **The repo is public:** the retailer number, emails, passwords and keys never go in code, tests, git or notes.
- **Live deploys need the owner's OK** for each change.
- **Verify, never guess:** look up every column, field, function name and path (e.g. `Schema.js`) before using it.
- **Support knows a store by its Store ID** (`stores.store_number`), never the retailer number (sensitive, Vault only).

## Code conventions

Every write runs inside `withLock`; validate the whole request before writing anything; errors are
`ApiError(code, message)` with a message the person at the counter can act on. New sheet columns go at the **end** of
a tab; call `ensureHeaders` before writing one and read them defensively (`dateLabel(undefined)` is "undefined").
`SlotState.remaining_count` is a formula column that must not move.

## Data (one spreadsheet per month, "Smart Scan — YYYY-MM", in Drive folder "Smart Scan Monthly Sheets")

Users, Sessions, SlotConfig, SlotState, ReserveInventory, Shipments, ReserveAdjustments, DailyCloseLog,
DailySummary, PackHistory, ShiftCloses, ShiftCloseLog (the last two from Oct 2026; added on first use before that).
Columns are in `Schema.js`. The owner reads these after each close but should not hand-edit them.

## Test and deploy

Run only the tests that cover the change (list in `docs/testing.md`), plus `node test/sw-version.js` for page changes.
Browser tests serve `config.js` pinned to Sheets unless a test passes `configJs` (harness `SHEETS_CONFIG` / `DB_CONFIG`).

```sh
npx @google/clasp push -f                 # push backend (clasp isn't installed globally; already logged in)
npx @google/clasp update-deployment AKfycbynoVRwuSj_n5VLMy4R3ZtfaPY4PMIzV0yrjCW-UU8hSlpfBmXhKu4Dy-SzcQ9pXtGJ -d "<what changed>"
git push origin main                      # publishes the pages (GitHub Pages, ~1 min)
```
Migrations that patch functions use `create or replace function pg_temp.patch` (`db push` runs all pending in one session).
After any migration: `node scripts/db-audit.js` (dev; `--prod` for the live one) must print "Nothing out of place".
Auto mode blocks `db push` (dev too): give the owner the command to run with `!`; dry-run (`--dry-run`) first for prod.
Always pin the CLI: `npx --yes supabase@2.122.0 db push --linked --yes` (dev). A bare `npx supabase` pulls v3, which
pushes to a local stack this Mac doesn't have. Prod: `. ~/.smart-scan/prod-db.env &&` … `db push --project-ref
ulxiphcgningbjgrvdui -p "$SUPABASE_PROD_DB_PASSWORD"`.
Dev (Free) is kept from pausing by `.github/workflows/dev-keep-awake.yml` (daily); this Mac's GitHub token can't push
workflow files, so the owner edits them on github.com. Supabase: this folder stays linked to the **dev** project; every **prod** command names `--project-ref` (see
docs/supabase.md), and prod changes need the owner's OK like any live deploy.
Deploy the backend before the pages when a page needs a new action. Pages: bump `CACHE` in sw.js +
`node test/sw-version.js --update` before every pages push. After deploying, `curl -sL "$URL"` should return
`{"ok":true,...,"slots":48}`, and an unknown-but-registered action should answer `unauthorized` (not `unknown_action`).
