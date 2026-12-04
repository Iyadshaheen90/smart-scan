-- app.trial_claims (0038) is read and written only by the postgres-owned trial helpers (postgres bypasses row
-- security). Said as a policy too, so the audit's "every table has a policy" holds: the API role sees no row.
create policy nobody on app.trial_claims for all to smart_scan_api using (false) with check (false);
