// What a store's subscription row becomes, from RevenueCat's v2 list of the store's subscriptions (design:
// "Changes of state"). Its own file so the node tests can load it (node strips the types): test/billing-state.js.
// Fields used, as RevenueCat answered on 2026-12-04 (sandbox): status trialing | active | expired | in_grace_period |
// in_billing_retry | paused | unknown | incomplete; gives_access (their source of truth for access);
// auto_renewal_status; current_period_ends_at / ends_at (ms); store; product_id; entitlements.items[].lookup_key.

const SOURCES: Record<string, string> = { stripe: 'stripe', app_store: 'app_store', play_store: 'play_store' };
const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

// What the row becomes (design: "Changes of state"). Exported for the tests.
export function rowFrom(subs: any[], now: number = Date.now()) {
  const end = (s: any) => s.current_period_ends_at || s.ends_at || 0;
  const live = subs.filter((s) => s.gives_access).sort((a, b) => end(b) - end(a));
  const pick = live[0] || [...subs].sort((a, b) => end(b) - end(a))[0];
  if (!pick) return { status: 'none' };
  const keys = ((pick.entitlements && pick.entitlements.items) || []).map((e: any) => e.lookup_key);
  const plan = keys.includes('pro') ? 'pro' : keys.includes('basic') ? 'basic' : null;
  const base = { plan, source: SOURCES[pick.store] || null, productId: pick.product_id || null,
    willRenew: ['will_renew', 'will_change_product', 'has_already_renewed'].includes(pick.auto_renewal_status),
    periodEnd: iso(end(pick)) };
  if (['in_grace_period', 'in_billing_retry'].includes(pick.status)) return { ...base, status: 'billing_issue' };
  if (pick.gives_access && pick.status === 'trialing') return { ...base, status: 'trialing', trialEnd: iso(end(pick)) };
  if (pick.gives_access) return { ...base, status: 'active' };
  // Ended. Kept as active until its end so store_access's 48-hour margin applies (a late renewal message never locks
  // a store mid-close); past that, expired.
  if (end(pick) && now < end(pick) + 48 * 3600e3) return { ...base, status: 'active', willRenew: false };
  return { ...base, status: 'expired' };
}

