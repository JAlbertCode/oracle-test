// Minimal Stripe client: v1 form requests with the secret key as HTTP Basic
// auth (as Stripe's docs show, `-u sk_test_...:`), and v2 JSON requests for
// creating test businesses.

const basicAuth = (secretKey: string): string => `Basic ${Buffer.from(`${secretKey}:`).toString('base64')}`;

/**
 * A secret key, or a Connect platform's secret key acting for a connected
 * account through the `Stripe-Account` header (Stripe's documented way to call
 * the API for an account connected to the platform).
 */
type StripeAuth = string | { key: string; account?: string };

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

/** The Stripe API version for v2 requests. */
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
const createTestBusiness = async (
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
  // Stripe takes a minute or two to verify a new test business.
  const deadline = Date.now() + 180_000;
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
 * payments, with Stripe's test-mode values (date of birth 1901-01-01 and the
 * file_identity_document_success document verify;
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
        // Stripe's test identity document that always verifies.
        documents: {
          primary_verification: { type: 'front_back', front_back: { front: 'file_identity_document_success' } },
        },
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

/**
 * A new connected test business the platform can debit (it carries the
 * business's losses) with payouts on. Each deployment gets its own, so its
 * Stripe Dashboard shows only this demo's sales, payouts and debits.
 */
export const testBusiness = async (key: string): Promise<string> => {
  const day = new Date().toISOString().slice(0, 10);
  const created = await createTestBusiness(key, `Lending example merchant ${day}`);
  if (!created.active) throw new Error(`the new test business is not active yet: ${created.missing.join('; ')}`);
  return created.id;
};

/**
 * Test sales of `cents` that settle at once, then a payout of what they added to
 * the business's balance: the sales less Stripe's fees, or less if earlier
 * activity (a repayment debit) left the balance lower. Returns the payout.
 */
export const salesAndPayout = async (
  key: string,
  account: string,
  cents: number,
): Promise<{ id: string; cents: number }> => {
  const auth = { key, account };
  await stripe(auth, 'POST', '/v1/payment_intents', {
    amount: cents,
    currency: 'usd',
    payment_method: 'pm_card_bypassPending', // Stripe's test card whose funds are available at once
    'automatic_payment_methods[enabled]': 'true',
    'automatic_payment_methods[allow_redirects]': 'never',
    confirm: 'true',
  });
  // The sale's funds can take a few seconds to count toward payouts.
  for (let attempt = 1; ; attempt++) {
    const balance = await stripe<{ available: { amount: number; currency: string }[] }>(auth, 'GET', '/v1/balance', {});
    const available = balance.available.find((b) => b.currency === 'usd')?.amount ?? 0;
    const amount = Math.min(cents, available);
    // Stripe's fee is a few percent; much less than that means the sale hasn't settled yet.
    if (amount >= cents * 0.9 || (attempt >= 6 && amount > 0)) {
      const payout = await stripe<{ id: string }>(auth, 'POST', '/v1/payouts', { amount, currency: 'usd' });
      return { id: payout.id, cents: amount };
    }
    if (attempt >= 6) throw new Error('the test sales did not reach the Stripe balance');
    await new Promise((r) => setTimeout(r, 5000));
  }
};

/** The bank account a business's payouts go to. */
export const payoutBank = async (key: string, account: string): Promise<string> => {
  const list = await stripe<{
    data: { id: string; object: string; currency: string; default_for_currency: boolean }[];
  }>(key, 'GET', `/v1/accounts/${account}/external_accounts`, { limit: 10, object: 'bank_account' });
  // USD payouts go to the account marked default for USD.
  const bank = list.data.find((a) => a.object === 'bank_account' && a.currency === 'usd' && a.default_for_currency);
  if (!bank) throw new Error('the test business has no bank account for payouts');
  return bank.id;
};
