// The billing function's mapping from RevenueCat's answer to the store's subscription row
// (supabase/functions/billing/state.ts). The first sample is RevenueCat's real v2 answer for a Stripe sandbox trial
// (2026-12-04, ids shortened); the rest change one field at a time. Run: node test/billing-state.js
const assert = require('node:assert/strict');

(async () => {
  const { rowFrom, refundedEnds } = await import('../supabase/functions/billing/state.ts');
  const NOW = Date.UTC(2026, 11, 4, 23, 16);
  const DAY = 864e5;
  const ent = (key) => ({ items: [{ lookup_key: key, object: 'entitlement', state: 'active' }] });
  const trial = { auto_renewal_status: 'will_renew', current_period_ends_at: 1797030932000, current_period_starts_at: 1796426132000,
    ends_at: 1797030932000, entitlements: ent('basic'), environment: 'sandbox', gives_access: true, product_id: 'prod7c3fde57c9',
    status: 'trialing', store: 'stripe', pending_changes: null };
  const end = new Date(1797030932000).toISOString();

  // Nothing at RevenueCat.
  assert.deepEqual(rowFrom([], NOW), { status: 'none' });
  // A trial (the real sample).
  assert.deepEqual(rowFrom([trial], NOW), { plan: 'basic', source: 'stripe', productId: 'prod7c3fde57c9', willRenew: true,
    periodEnd: end, status: 'trialing', trialEnd: end });
  // Cancelled during the trial (real: auto_renewal_status will_not_renew, still gives access).
  assert.equal(rowFrom([{ ...trial, auto_renewal_status: 'will_not_renew' }], NOW).willRenew, false);
  assert.equal(rowFrom([{ ...trial, auto_renewal_status: 'will_not_renew' }], NOW).status, 'trialing');
  // Paid, Pro.
  const paid = { ...trial, status: 'active', entitlements: ent('pro') };
  assert.equal(rowFrom([paid], NOW).status, 'active');
  assert.equal(rowFrom([paid], NOW).plan, 'pro');
  assert.equal(rowFrom([paid], NOW).trialEnd, undefined);
  // Downgrade waiting for the renewal: still Pro now, still renews.
  assert.equal(rowFrom([{ ...paid, auto_renewal_status: 'will_change_product' }], NOW).willRenew, true);
  // Payment problems keep the plan (the store's own retries).
  assert.equal(rowFrom([{ ...paid, status: 'in_billing_retry', gives_access: false }], NOW).status, 'billing_issue');
  assert.equal(rowFrom([{ ...paid, status: 'in_grace_period' }], NOW).status, 'billing_issue');
  // Ended 1 day ago: active until the 48-hour margin is over, not renewing.
  const ended = { ...paid, status: 'expired', gives_access: false, current_period_ends_at: NOW - DAY, ends_at: NOW - DAY };
  assert.deepEqual([rowFrom([ended], NOW).status, rowFrom([ended], NOW).willRenew], ['active', false]);
  // Ended 3 days ago: expired.
  assert.equal(rowFrom([{ ...ended, current_period_ends_at: NOW - 3 * DAY, ends_at: NOW - 3 * DAY }], NOW).status, 'expired');
  // An old ended one and a new live one: the live one wins.
  const old = { ...ended, entitlements: ent('basic'), current_period_ends_at: NOW - 30 * DAY, ends_at: NOW - 30 * DAY };
  assert.equal(rowFrom([old, paid], NOW).plan, 'pro');
  assert.equal(rowFrom([old, paid], NOW).status, 'active');
  // Bought in an app later: the source follows the store.
  assert.equal(rowFrom([{ ...paid, store: 'app_store' }], NOW).source, 'app_store');
  assert.equal(rowFrom([{ ...paid, store: 'promotional' }], NOW).source, null);
  // Status "unknown": gives_access decides (RevenueCat's rule).
  assert.equal(rowFrom([{ ...paid, status: 'unknown' }], NOW).status, 'active');
  // Refunds (shapes from the sandbox test 2026-12-08: v1 expires_date in whole seconds, refunded_at set).
  const endedNow = { ...ended, current_period_ends_at: NOW - 60e3, ends_at: NOW - 60e3 };
  const v1 = (expires, refundedAt) => ({ prod_x: { expires_date: new Date(expires).toISOString().replace(/\.\d{3}Z$/, 'Z'), refunded_at: refundedAt,
    unsubscribe_detected_at: null } });
  assert.deepEqual(refundedEnds(v1(NOW - 60e3, '2026-12-04T23:10:00Z')), [NOW - 60e3]);
  assert.deepEqual(refundedEnds(v1(NOW - 60e3, null)), []);
  assert.deepEqual(refundedEnds(null), []);
  // Refunded and ended: expired at once (no 48-hour margin).
  assert.deepEqual([rowFrom([endedNow], NOW, refundedEnds(v1(NOW - 60e3, 'x'))).status,
    rowFrom([endedNow], NOW, refundedEnds(v1(NOW - 60e3, 'x'))).willRenew], ['expired', false]);
  // Ended without a refund: the margin as before.
  assert.equal(rowFrom([endedNow], NOW, refundedEnds(v1(NOW - 60e3, null))).status, 'active');
  // Refunded but still giving access (a goodwill refund in Stripe): unchanged.
  assert.equal(rowFrom([paid], NOW, refundedEnds(v1(paid.ends_at, 'x'))).status, 'active');
  // An older refunded subscription doesn't touch a newer one that ended normally.
  assert.equal(rowFrom([endedNow], NOW, [NOW - 40 * DAY]).status, 'active');
  console.log('billing-state: all pass');
})().catch((e) => { console.error(e); process.exit(1); });
