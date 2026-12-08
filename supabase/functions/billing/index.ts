// Subscriptions step 3 + 4 (owner 2026-12-04; design: ~/.claude/plans/smart-scan-subscriptions-design.md).
// Stripe and RevenueCat never talk to the pages. RevenueCat tells this function that something changed; this function
// asks RevenueCat what is true NOW for that store and writes it (service_set_subscription, migration 0038). It never
// applies a message's own fields, so a late or repeated message can't put the row in a wrong state.
//
//   From the owner's pages (their sign-in as the bearer; billing_check makes sure they own the store):
//   POST { action: 'checkout', storeId, plan: 'basic' | 'pro', period: 'month' | 'year', returnUrl }
//        -> { ok, data: { url } }   Stripe's payment page. 7 free days only when billing_check says the store's
//           retailer number never had a trial (held 30 minutes for this store meanwhile).
//   POST { action: 'refresh', storeId, sessionId? } -> { ok, data: subscription }   back from checkout (the session
//           tells RevenueCat about the new subscription at once), or Restore Purchases.
//   POST { action: 'portal', storeId, returnUrl }   -> { ok, data: { url } }  Stripe's Manage Subscription page.
//   errors: { ok: false, code, error }
//
//   From RevenueCat (Integrations → Webhooks; Authorization header = REVENUECAT_WEBHOOK_AUTH):
//   POST { event: { id, type, app_user_id, original_app_user_id, aliases, environment, ... } } -> 200
//
//   From the nightly job (pg_cron + pg_net, migration 0040; header x-billing-recheck = the key in Vault):
//   POST { action: 'recheck' } -> { ok, checked, failed }   syncs every store service_billing_due lists (ending within
//           3 days or already ended), in case a RevenueCat message never came. 401 on a wrong key.
//
// RevenueCat's customer id for a store is `store:<store uuid>` (the store owns the purchase, not the person).
// Secrets (sh scripts/push-billing-secrets.sh): STRIPE_SECRET_KEY, REVENUECAT_V2_SECRET_KEY, REVENUECAT_PROJECT_ID,
// REVENUECAT_STRIPE_PUBLIC_KEY, REVENUECAT_WEBHOOK_AUTH, BILLING_ENV ('sandbox' on dev; 'production' on prod).
// Deploy: npx --yes supabase@2.122.0 functions deploy billing --use-api --no-verify-jwt
//   (no JWT check by Supabase: RevenueCat can't send one. Owner calls are checked by billing_check with their token.)

import { refundedEnds, rowFrom } from './state.ts';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const ANON = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const STRIPE_KEY = Deno.env.get('STRIPE_SECRET_KEY') || '';
const RC_KEY = Deno.env.get('REVENUECAT_V2_SECRET_KEY') || '';
const RC_PROJECT = Deno.env.get('REVENUECAT_PROJECT_ID') || '';
const RC_STRIPE_PUBLIC = Deno.env.get('REVENUECAT_STRIPE_PUBLIC_KEY') || '';
const WEBHOOK_AUTH = Deno.env.get('REVENUECAT_WEBHOOK_AUTH') || '';
const ENV = Deno.env.get('BILLING_ENV') === 'production' ? 'production' : 'sandbox';

// Stripe prices (not secret). Sandbox: made 2026-12-04. Production: filled in before launch.
const PRICES: Record<string, Record<string, Record<string, string>>> = {
  sandbox: {
    basic: { month: 'price_1Uj3jBHonXduszlOT30J0Tyl', year: 'price_1Uj3pSHonXduszlOZDa3pHXM' },
    pro: { month: 'price_1Uj3l4HonXduszlOYxNqVVcl', year: 'price_1Uj3qqHonXduszlOaZKugjgb' },
  },
  production: { basic: {}, pro: {} },
};
const TRIAL_DAYS = 7;
// Where checkout and Manage Subscription may send the owner back to: the live pages, or a test on this Mac.
const RETURN_OK = [/^https:\/\/iyadshaheen90\.github\.io\/smart-scan\//, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
class ApiError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// ---------- Database ----------

async function rpc(fn: string, body: unknown, token: string) {
  const res = await fetch(`${URL_}/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(body),
    headers: { apikey: token === SERVICE ? SERVICE : ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  const data = await res.json().catch(() => null);
  if (res.ok) return data;
  if (data && data.hint) throw new ApiError(data.hint, data.message);
  if (res.status === 401) throw new ApiError('unauthorized', 'Your session has ended. Please sign in again.');
  throw new Error(`${fn}: ${res.status} ${JSON.stringify(data)}`);
}

// ---------- Stripe (form-encoded API) ----------

function form(params: Record<string, string | number | undefined>) {
  const f = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') f.append(k, String(v));
  return f;
}
async function stripe(method: string, path: string, params?: Record<string, string | number | undefined>) {
  const res = await fetch(`https://api.stripe.com/v1${path}`, { method, body: params ? form(params) : undefined,
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' } });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`stripe ${path}: ${res.status} ${data && data.error && data.error.message}`);
  return data;
}

// ---------- RevenueCat ----------

const appUserId = (storeId: string) => `store:${storeId}`;
const STORE_ID = /^store:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

// Tells RevenueCat about a Stripe subscription now (otherwise it learns from Stripe's own messages a little later).
async function postStripeReceipt(storeId: string, subscriptionId: string) {
  const res = await fetch('https://api.revenuecat.com/v1/receipts', { method: 'POST',
    body: JSON.stringify({ app_user_id: appUserId(storeId), fetch_token: subscriptionId }),
    headers: { Authorization: `Bearer ${RC_STRIPE_PUBLIC}`, 'X-Platform': 'stripe', 'Content-Type': 'application/json' } });
  if (!res.ok) throw new Error(`revenuecat receipts: ${res.status} ${await res.text()}`);
}

// The store's subscriptions as RevenueCat knows them (v2). A store RevenueCat never saw has none.
async function rcSubscriptions(storeId: string): Promise<any[]> {
  const res = await fetch(`https://api.revenuecat.com/v2/projects/${RC_PROJECT}/customers/${encodeURIComponent(appUserId(storeId))}/subscriptions?limit=50`,
    { headers: { Authorization: `Bearer ${RC_KEY}` } });
  const data = await res.json().catch(() => null);
  if (res.status === 404 && data && data.type === 'resource_missing') return [];
  if (!res.ok || !data) throw new Error(`revenuecat subscriptions: ${res.status} ${JSON.stringify(data)}`);
  return (data.items || []).filter((s: any) => s.environment === ENV);
}

// v1's subscriptions (keyed by product), only for refunded_at (state.ts refundedEnds). The Stripe public key reads it
// (sandbox 2026-12-08). If it can't be read, the sync goes on without it: a refund then gets the 48-hour margin.
async function rcV1Subscriptions(storeId: string): Promise<Record<string, any> | null> {
  try {
    const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId(storeId))}`,
      { headers: { Authorization: `Bearer ${RC_STRIPE_PUBLIC}`, 'X-Platform': 'stripe' } });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) { console.error('revenuecat v1 subscriber', res.status); return null; }
    return (data.subscriber && data.subscriber.subscriptions) || {};
  } catch (e) {
    console.error('revenuecat v1 subscriber', String(e).slice(0, 200));
    return null;
  }
}

// Ask RevenueCat, write the row. Returns the page's subscription.
async function sync(storeId: string, extra: Record<string, unknown> = {}) {
  const [subs, v1] = await Promise.all([rcSubscriptions(storeId), rcV1Subscriptions(storeId)]);
  const row = rowFrom(subs, Date.now(), refundedEnds(v1));
  return await rpc('service_set_subscription', { p_store: storeId, req: { ...row, ...extra, fromProvider: true } }, SERVICE);
}

// ---------- Owner actions ----------

function returnUrl(raw: unknown) {
  const url = String(raw || '');
  if (!RETURN_OK.some((r) => r.test(url))) throw new ApiError('bad_request', 'Open this from the app.');
  return url;
}
const withQuery = (url: string, q: string) => url.split('#')[0] + (url.includes('?') ? '&' : '?') + q;

async function checkout(req: any, token: string) {
  const plan = String(req.plan), period = String(req.period);
  const price = PRICES[ENV][plan] && PRICES[ENV][plan][period];
  if (!price) throw new ApiError('bad_request', 'Pick a plan.');
  const back = returnUrl(req.returnUrl);
  const check = await rpc('billing_check', { p_store: req.storeId, req: { reserve: true } }, token);
  if (check.status === 'comp') throw new ApiError('already_paid', 'Your store has Pro for free.');
  if (['active', 'trialing', 'billing_issue'].includes(check.status)) {
    if (check.source && check.source !== 'stripe') throw new ApiError('already_paid', 'This store pays in the phone app. Change it there.');
    throw new ApiError('already_paid', 'Your store has a plan. Use Manage Subscription to change it.');
  }
  const id = appUserId(req.storeId);
  const session = await stripe('POST', '/checkout/sessions', {
    mode: 'subscription',
    'line_items[0][price]': price, 'line_items[0][quantity]': 1,
    customer: check.providerCustomer || undefined,
    client_reference_id: req.storeId,
    'metadata[app_user_id]': id, 'metadata[store_id]': req.storeId, 'metadata[bought_by]': check.userId,
    'subscription_data[metadata][app_user_id]': id,
    'subscription_data[trial_period_days]': check.trial === 'eligible' ? TRIAL_DAYS : undefined,
    payment_method_collection: 'always',
    success_url: withQuery(back, 'checkout=done&session_id={CHECKOUT_SESSION_ID}'),
    cancel_url: withQuery(back, 'checkout=cancelled'),
  });
  return { url: session.url, trial: check.trial === 'eligible' };
}

async function refresh(req: any, token: string) {
  await rpc('billing_check', { p_store: req.storeId, req: {} }, token);  // the owner of this store
  const extra: Record<string, unknown> = {};
  if (req.sessionId) {
    const s = await stripe('GET', `/checkout/sessions/${encodeURIComponent(String(req.sessionId))}`);
    if (s.client_reference_id !== req.storeId) throw new ApiError('bad_request', 'That payment is for another store.');
    if (s.subscription) await postStripeReceipt(req.storeId, s.subscription);
    if (s.customer) extra.providerCustomer = s.customer;
    if (s.metadata && s.metadata.bought_by) extra.boughtBy = s.metadata.bought_by;
  }
  return await sync(req.storeId, extra);
}

async function portal(req: any, token: string) {
  const back = returnUrl(req.returnUrl);
  const check = await rpc('billing_check', { p_store: req.storeId, req: {} }, token);
  if (check.source && check.source !== 'stripe') throw new ApiError('other_store', 'Manage it in the phone app.');
  if (!check.providerCustomer) throw new ApiError('no_plan', 'No plan to manage yet.');
  const p = await stripe('POST', '/billing_portal/sessions', { customer: check.providerCustomer, return_url: withQuery(back, 'checkout=back') });
  return { url: p.url };
}

// ---------- RevenueCat webhook ----------

// Same length and every byte compared, so the time taken says nothing about the secret.
function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function webhook(event: any) {
  const ids = [event.app_user_id, event.original_app_user_id, ...(event.aliases || [])];
  const storeId = ids.map((x) => STORE_ID.exec(String(x || ''))).find(Boolean)?.[1];
  if (!storeId) { console.log('billing webhook: no store in', event.type, event.id); return; }
  const fresh = await rpc('service_log_billing_event', { p_store: storeId,
    req: { id: event.id, type: event.type, environment: event.environment, payload: event } }, SERVICE);
  if (!fresh) return;  // a retry of one already done
  try {
    await sync(storeId);
    await rpc('service_billing_event_done', { p_store: storeId, req: { id: event.id } }, SERVICE);
  } catch (e) {
    await rpc('service_billing_event_done', { p_store: storeId, req: { id: event.id, error: String(e).slice(0, 500) } }, SERVICE).catch(() => {});
    throw e;  // 500: RevenueCat tries again
  }
}

// ---------- Nightly re-check ----------

// The database checks the key and lists the stores; each is synced on its own, so one failure doesn't stop the rest.
async function recheck(key: string) {
  const due: string[] = await rpc('service_billing_due', { req: { key } }, SERVICE);
  let failed = 0;
  for (let i = 0; i < due.length; i += 4) {
    const results = await Promise.allSettled(due.slice(i, i + 4).map((id) => sync(id)));
    results.forEach((r, j) => {
      if (r.status === 'rejected') { failed += 1; console.error('billing recheck', due[i + j], String(r.reason).slice(0, 300)); }
    });
  }
  console.log(`billing recheck: ${due.length} checked, ${failed} failed`);
  return { checked: due.length, failed };
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const body = await request.json().catch(() => ({}));
  const auth = request.headers.get('Authorization') || '';
  try {
    if (body && body.event && !body.action) {
      if (!sameSecret(auth, WEBHOOK_AUTH)) return answer({ ok: false }, 401);
      await webhook(body.event);
      return answer({ ok: true });
    }
    if (body && body.action === 'recheck') {
      const key = request.headers.get('x-billing-recheck') || '';
      if (!key) return answer({ ok: false }, 401);
      try { return answer({ ok: true, ...(await recheck(key)) }); }
      catch (e) { if (e instanceof ApiError && e.code === 'forbidden') return answer({ ok: false }, 401); throw e; }
    }
    const token = auth.replace(/^Bearer\s+/i, '');
    if (!token || token === ANON) throw new ApiError('unauthorized', 'Your session has ended. Please sign in again.');
    if (!body.storeId) throw new ApiError('bad_request', 'No store.');
    if (body.action === 'checkout') return answer({ ok: true, data: await checkout(body, token) });
    if (body.action === 'refresh') return answer({ ok: true, data: await refresh(body, token) });
    if (body.action === 'portal') return answer({ ok: true, data: await portal(body, token) });
    throw new ApiError('unknown_action', 'Unknown action.');
  } catch (e) {
    if (e instanceof ApiError) return answer({ ok: false, code: e.code, error: e.message });
    console.error(e);
    if (body && body.event && !body.action) return answer({ ok: false }, 500);
    return answer({ ok: false, code: 'server_error', error: 'Something went wrong on the server. Try again.' });
  }
});
