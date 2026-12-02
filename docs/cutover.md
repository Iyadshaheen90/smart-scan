# Cutover to the database: Dec 1, 2026 (checklist, written 2026-11-12)

The steps for moving Route 66 Liquor from Sheets to the database, with the gaps the 2026-11-12 rehearsal found. Read
this before any cutover work. The review behind it: `docs/db-review-2026-11.md`. Commands and details: `docs/supabase.md`.

## Gaps found in the rehearsal (fix or accept before Nov 30)

1. **Phones can keep writing to Sheets after the switch.** A new deploy shows "from the 2nd page", and a page left open
   keeps its old code. A phone with a Sheets sign-in that is still good (12 h; the owner signs in around the 11 pm
   close) can save a shift close, an activation or a shipment to Sheets on Dec 1, and the database never sees it.
   **Built and deployed 2026-11-12 (backend @42, pages sw v68; the lock is off): a "moved" lock on the Sheets backend** (`node scripts/import-sheets.js lock`;
   every action except sign-in, the export and the lock answers "Smart Scan was updated. Close the app and open it
   again."), turned on right after the export; `unlock` is for a rollback.
2. **Nothing checks that the Nov 30 close is in the export.** If that close is still waiting on a phone (no
   connection), the export misses it; after the switch the phone sends it to the database, which refuses it as the
   wrong day, and those sales land in Dec 1. **Built 2026-11-12:** `check` prints the newest close in the export; `prod` stops when
   it is older than yesterday and otherwise asks the owner to confirm it is the last close.
3. **Employees need a working sign-in before they open on Dec 1.** Invite emails landed in Spam in the test and the
   links last 24 h. Do the invites on Nov 27–29, not on the night.
4. **Rolling back is only clean before the first save on the database.** After that, whatever was saved on the
   database has to be entered again on Sheets by hand, and Sheets needs December started. So the go / no-go is at
   step 9, not later.
5. **Clear and import are two calls on prod.** If the import fails after the clear, the live store is empty until it
   is run again (the sheets are untouched, and `check` has already proved the same rows on dev). Accepted; don't switch
   until step 7 prints "Everything matches the check".

## Before Nov 30

- [x] Decide on the fixes in `docs/db-review-2026-11.md` (finding 1 is money; finding 2 starts to matter on Dec 1).
      Findings 1-2 fixed in 0027, finding 3 in 0028, both on prod (checked 2026-11-27: prod has 1-32). The smaller notes
      stay open; none matters for Dec 1.
- [x] Sheets "moved" lock (backend @42 + pages sw v68) and migration 0027 (dev + prod) deployed 2026-11-12.
- [x] Owner ran `node scripts/db-audit.js --prod` 2026-11-12: 27 migrations, 1 real store, "Nothing out of place".
      Run it again after any new migration on prod.
- [x] Prod matches dev (checked 2026-11-27: migrations 1-32, 0033 dev only; members, support, signin same code hashes; same 4 secrets): same migrations (**except 0033 subscriptions step 1: prod only after the cutover settles; push prod migrations by name, not a blanket `db push`, until then**), `members` + `support` + `signin` functions deployed, the 3 function secrets and the
      status-link secret set, auth settings pushed (`docs/supabase.md`).
- [x] Nov 27–29 (done; sam has no password → Reset Password on Dec 1) (needs pages sw v70 or newer, so opening the invite doesn't move a phone to the database):
      `node scripts/import-sheets.js invite --all` (owner types `send`). Each employee adds the store's
      Gmail to contacts, checks Spam, and chooses a password. Run `invite --all` again the next day: everyone should
      be "skipped: already has a password". Anyone left: the owner uses Reset Password on Dec 1 (database).
- [x] A dry run any evening: `export` (owner, in Terminal) then `check`. It must end with "reads the same as the sheets".
      Done 2026-11-27: 26 reads the same. It first failed on `subscription` (0033 is on dev, where `check` runs; Sheets has
      none); import-compare.js now drops it like test/parity does, else `prod` would have stopped on Nov 30.
- [x] Test the rollback once on a test phone or browser: `BACKEND` back to 'sheets' in a local copy opens Sheets sign-in.
      Done 2026-11-27 as `node test/browser/rollback.js` (passes; fails when the config isn't switched back). Note: saved
      page answers are kept per username, so Home may show the database's numbers dimmed for a moment before Sheets answers.

## The night of Nov 30 (after the store closes; owner present) — DONE 2026-11-30: export 23:18, locked, prod matched, v84 `af8e0a5` live 23:40, owner said go

1. [x] Close Day for Nov 30 on Sheets as usual. On Home, check it shows closed and **no close is waiting to be sent**
       on any phone (the owner's and each employee's who worked that day).
2. [x] Nobody uses the app from here until step 10.
3. [x] Owner, in Terminal: `node scripts/import-sheets.js export`.
4. [x] Owner, in Terminal: `node scripts/import-sheets.js lock` ("The Sheets backend is LOCKED").
5. [x] `node scripts/import-sheets.js prod` (runs the check first; the owner types the store name to clear the practice
       data, and confirms the newest close is 2026-11-30). It must end with "Everything matches the check".
6. [x] Owner's OK, then: `BACKEND = 'supabase'` in `src/config.js`, bump `CACHE` in `sw.js`,
       `node test/sw-version.js --update`, run the page tests that cover sign-in, `git push origin main`.
7. [x] Wait for the new version (`curl` the live `sw.js`: the new `CACHE`).
8. [x] Owner's phone: open the app twice (the 2nd open has the new version), sign in with email or username (a new phone also asks for the Store ID). Check: Home totals
       and Months for September, October and November equal the sheets; Slots shows every live pack with the right
       top ticket; Back Stock counts are right; Manage Employees lists everyone.
9. [x] **Go / no-go.** Anything wrong: set `BACKEND = 'sheets'`, bump `CACHE`, push, `node scripts/import-sheets.js unlock`. Nothing was
       saved on the database yet, so nothing is lost.
10. [x] (done 2026-12-01) More → Retailer Number: enter it if it's empty (the import can't read the Sheets copy). More → Store Info:
        address and phone.

## Dec 1

- [x] (done 2026-12-01; sam reset the password first) First employee of the day opens the app twice and signs in with their email or username + the password they chose (a new phone also asks for the Store ID; the owner finds it in More → Store Info).
- [x] (done 2026-12-02: numbers match) After the first shift close and that night's Close Day, the owner checks the
      numbers against the lottery terminal as usual.
- [x] ~~"Scan the back"~~ not needed (owner 2026-12-01): never built; the imported packs stay counted per game without numbers and run out on their own. New shipments are scanned by pack number. Don't re-scan old packs as a shipment (it would count in the month's "Shipments in").
- [ ] Keep the sheets as they are (read-only archive). Leave the "moved" lock on.

## If something goes wrong after Dec 1 has sales on the database

Don't switch back on your own. Fix forward on the database if possible (every action has an undo; Report a Problem
reaches support). Switching back means: lock off, `BACKEND = 'sheets'`, Start New Month for December on Sheets, and
entering by hand everything saved on the database since the switch (Months → Download gives the Excel of it).
