// Minimal Stripe client for the demo: v1 form requests with the secret key as
// HTTP Basic auth (as Stripe's docs show, `-u sk_test_...:`), and v2 JSON
// requests for creating test businesses.

// The demo server imports this module first, so .env is loaded here.
try {
  process.loadEnvFile(new URL('../.env', import.meta.url));
} catch {
  // No .env: the key must come from the shell environment.
}

export const basicAuth = (secretKey: string): string => `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;

/**
 * A secret key, or a Connect platform's secret key acting for a connected
 * account through the `Stripe-Account` header (Stripe's documented way to call
 * the API for an account connected to the platform).
 */
export type StripeAuth = string | { key: string; account?: string };

/** The request headers that authenticate as `auth`. */
export const authHeaders = (auth: StripeAuth): Record<string, string> => {
  const { key, account } = typeof auth === 'string' ? { key: auth, account: undefined } : auth;
  return { authorization: basicAuth(key), ...(account ? { 'stripe-account': account } : {}) };
};

const encode = (params: Record<string, string | number | string[]>): string => {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const v of value) form.append(`${key}[]`, v);
    else form.append(key, String(value));
  }
  return form.toString();
};

export const stripe = async <T = Record<string, unknown>>(
  secretKey: StripeAuth,
  method: 'GET' | 'POST',
  path: string,
  params: Record<string, string | number | string[]> = {},
): Promise<T> => {
  const body = method === 'POST' ? encode(params) : undefined;
  const query = method === 'GET' && Object.keys(params).length ? `?${encode(params)}` : '';
  const res = await fetch(`https://api.stripe.com${path}${query}`, {
    method,
    headers: {
      ...authHeaders(secretKey),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const json = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(`Stripe ${method} ${path}: ${json.error?.message ?? res.status}`);
  return json;
};

export const requireTestKey = (key: string | undefined): string => {
  if (!key) throw new Error('Set STRIPE_SECRET_KEY to a test-mode secret key (sk_test_...)');
  if (!key.startsWith('sk_test_') && !key.startsWith('rk_test_')) {
    throw new Error('Use a test-mode key (sk_test_ or rk_test_). This demo never touches live mode.');
  }
  return key;
};

/** Largest single test sale; bigger totals are split across several sales. */
const MAX_SALE_CENTS = 50_000_00;
const MIN_SALE_CENTS = 50; // Stripe's minimum USD charge
const MAX_SALES_TOTAL = 5_000_000;

/**
 * Create test-mode sales adding up to `dollars`, using Stripe's
 * pm_card_bypassPending test card so the funds land in the available balance.
 */
export const createSales = async (
  secretKey: StripeAuth,
  dollars: number,
): Promise<{ count: number; cents: number }> => {
  if (!Number.isFinite(dollars) || dollars < 1) throw new Error('Enter an amount of at least $1');
  if (dollars > MAX_SALES_TOTAL) throw new Error(`Add at most $${MAX_SALES_TOTAL.toLocaleString()} at a time`);
  const cents = Math.round(dollars * 100);
  const chunks: number[] = [];
  for (let left = cents; left > 0; left -= MAX_SALE_CENTS) chunks.push(Math.min(left, MAX_SALE_CENTS));
  const last = chunks.length - 1;
  if (last > 0 && (chunks[last] ?? 0) < MIN_SALE_CENTS) {
    chunks[last - 1] = (chunks[last - 1] ?? 0) - MIN_SALE_CENTS;
    chunks[last] = (chunks[last] ?? 0) + MIN_SALE_CENTS;
  }
  // Ten at a time keeps well under Stripe's test-mode rate limit.
  for (let i = 0; i < chunks.length; i += 10) {
    await Promise.all(
      chunks.slice(i, i + 10).map((amount, j) =>
        stripe(secretKey, 'POST', '/v1/payment_intents', {
          amount,
          currency: 'usd',
          payment_method: 'pm_card_bypassPending',
          confirm: 'true',
          'automatic_payment_methods[enabled]': 'true',
          'automatic_payment_methods[allow_redirects]': 'never',
          description: `oracle-test demo sale ${i + j + 1}`,
        }),
      ),
    );
  }
  return { count: chunks.length, cents };
};

/** The Accounts v2 API version Stripe named when it refused the v1 call. */
const STRIPE_V2_VERSION = '2026-10-28.endive';

/** A JSON request to Stripe's v2 API (bearer auth, Stripe-Version header). */
const stripeV2 = async <T = Record<string, unknown>>(
  secretKey: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> => {
  const res = await fetch(`https://api.stripe.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${secretKey}`,
      'stripe-version': STRIPE_V2_VERSION,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(`Stripe ${method} ${path}: ${json.error?.message ?? res.status}`);
  return json;
};

type V2Account = {
  id: string;
  configuration?: { merchant?: { capabilities?: { card_payments?: { status?: string } } } };
  requirements?: { entries?: { description?: string; awaiting_action_from?: string }[] };
};

/**
 * Create a test business connected to this platform with Accounts v2 (Stripe
 * refuses v1 account creation for new Connect platforms), with the platform
 * accepting Stripe's terms on its behalf, then wait for card payments to turn
 * on. Returns the account id and, if payments are not active yet, what Stripe
 * says is still missing. Test mode only.
 * https://docs.stripe.com/api/v2/core/accounts/create
 */
export const createTestBusiness = async (
  platformKey: string,
  name: string,
): Promise<{ id: string; active: boolean; missing: string[] }> => {
  requireTestKey(platformKey);
  const account = await stripeV2<V2Account>(platformKey, 'POST', '/v2/core/accounts', {
    display_name: name,
    contact_email: 'test-business@example.com',
    identity: {
      country: 'US',
      attestations: { terms_of_service: { account: { date: new Date().toISOString(), ip: '127.0.0.1' } } },
    },
    dashboard: 'none',
    defaults: {
      currency: 'usd',
      responsibilities: { fees_collector: 'application', losses_collector: 'application' },
    },
    configuration: {
      merchant: { capabilities: { card_payments: { requested: true } } },
      recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
    },
    include: ['configuration.merchant', 'requirements'],
  });
  const notes = await completeTestBusiness(platformKey, account.id);
  const read = () =>
    stripeV2<V2Account>(
      platformKey,
      'GET',
      `/v2/core/accounts/${account.id}?include=configuration.merchant&include=requirements`,
    );
  let current = account;
  const deadline = Date.now() + 20_000;
  while (current.configuration?.merchant?.capabilities?.card_payments?.status !== 'active' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    current = await read();
  }
  const active = current.configuration?.merchant?.capabilities?.card_payments?.status === 'active';
  const missing = [
    ...(current.requirements?.entries ?? []).map((e) => e.description ?? 'unnamed requirement'),
    ...notes,
  ];
  return { id: account.id, active, missing };
};

/**
 * Fill what Stripe asked for before a new test business can take card
 * payments, with Stripe's test-mode values (date of birth 1901-01-01 verifies;
 * https://accessible.stripe.com validates; routing 110000000 is Stripe's test
 * bank). Returns notes on anything Stripe refused.
 */
const completeTestBusiness = async (platformKey: string, id: string): Promise<string[]> => {
  const notes: string[] = [];
  await stripeV2(platformKey, 'POST', `/v2/core/accounts/${id}`, {
    identity: {
      entity_type: 'individual',
      individual: {
        given_name: 'Test',
        surname: 'Business',
        email: 'test-business@example.com',
        date_of_birth: { day: 1, month: 1, year: 1901 },
        // Stripe's test values: this line1 is a full address match, SSN 000000000 verifies.
        address: {
          country: 'US',
          line1: 'address_full_match',
          city: 'San Francisco',
          state: 'CA',
          postal_code: '94111',
        },
        id_numbers: [{ type: 'us_ssn', value: '000000000' }],
      },
    },
    defaults: { profile: { business_url: 'https://accessible.stripe.com' } },
    configuration: { merchant: { mcc: '5734', statement_descriptor: { descriptor: 'TEST BUSINESS' } } },
  }).catch((e: Error) => notes.push(`profile update refused: ${e.message}`));
  // Stripe's test phone is 0000000000; v2 may want it in +1 form, so try both.
  const setPhone = (phone: string) =>
    stripeV2(platformKey, 'POST', `/v2/core/accounts/${id}`, { identity: { individual: { phone } } });
  await setPhone('0000000000')
    .catch(() => setPhone('+10000000000'))
    .catch((e: Error) => notes.push(`phone refused: ${e.message}`));
  // Payout bank account, through the v1 endpoint (Stripe accepts v2 account ids on v1 endpoints).
  await stripe(platformKey, 'POST', `/v1/accounts/${id}/external_accounts`, {
    'external_account[object]': 'bank_account',
    'external_account[country]': 'US',
    'external_account[currency]': 'usd',
    'external_account[routing_number]': '110000000',
    'external_account[account_number]': '000123456789',
  }).catch((e: Error) => notes.push(`bank account refused: ${e.message}`));
  return notes;
};

/** Refund up to `cents` of the newest payments on the account `auth` acts for. Returns cents refunded. */
export const refundSales = async (auth: StripeAuth, cents: number): Promise<number> => {
  let left = cents;
  let startingAfter: string | undefined;
  while (left > 0) {
    const page = await stripe<{
      data: { id: string; amount: number; amount_refunded: number; status: string }[];
      has_more: boolean;
    }>(auth, 'GET', '/v1/charges', { limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    for (const charge of page.data) {
      const open = charge.status === 'succeeded' ? charge.amount - charge.amount_refunded : 0;
      if (open <= 0 || left <= 0) continue;
      const amount = Math.min(open, left);
      await stripe(auth, 'POST', '/v1/refunds', { charge: charge.id, amount });
      left -= amount;
    }
    const last = page.data.at(-1);
    if (!page.has_more || !last) break;
    startingAfter = last.id;
  }
  return cents - left;
};
