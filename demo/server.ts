// Local demo: connect or create a Stripe test business, give it revenue, and prove
// which tier its balance clears without revealing the balance. The zkFetch
// client and both attestors run in this process; the two Reclaim witnesses are
// separate processes (`npm run dev` starts everything). The contract runs in
// the Compact runtime simulator.
//
// Privacy rules this file keeps:
// - The page never receives a balance, a Stripe account id or a key.
// - Witnesses and attestors get the platform key and the account id only as
//   secret headers, which Reclaim redacts, so they see the figure but not whose.
// - The contract stores the public name and the offer, never the figure.
// - Logs never print account ids or figures.
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { zkFetchPolicyHashOf } from '@thoth/zk-tls';
import { zkFetchProver } from '@thoth/zk-tls/prover';
import { collectSubmission, label32, makeAttestor, type Operator } from '../contract/src/attest.js';
import { APP_ID, contractTiers, POLICY, TIERS } from '../contract/src/policy.js';
import { RevenueGateSim } from '../contract/src/simulator.js';
import {
  authHeaders,
  basicAuth,
  createSales,
  createTestBusiness,
  refundSales,
  requireTestKey,
  type StripeAuth,
  stripe,
} from './stripe.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 3000);
const ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const WITNESS_URLS = (process.env.WITNESS_URLS ?? 'ws://localhost:8101/ws,ws://localhost:8102/ws')
  .split(',')
  .map((u) => u.trim())
  .filter(Boolean);

// The platform: its own test-mode key and its Connect client id. The key is the
// app's credential; Stripe lets it act for an account only after that account
// has connected to this platform.
const platformKey = requireTestKey(process.env.STRIPE_SECRET_KEY);
// Connecting through Stripe is the way in, so the Connect OAuth client id is required.
const connectClientId = process.env.STRIPE_CONNECT_CLIENT_ID ?? '';
if (!connectClientId.startsWith('ca_')) {
  throw new Error("Set STRIPE_CONNECT_CLIENT_ID to your platform's test-mode Connect client id (ca_...). See README.");
}
const REDIRECT_URI = `http://localhost:${PORT}/oauth/callback`;

/** A Reclaim witness serves its signing address at /address on the same port. */
const witnessAddress = async (wsUrl: string): Promise<string> => {
  const url = new URL(wsUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.pathname = '/address';
  const res = await fetch(url).catch(() => null);
  if (!res?.ok) throw new Error(`witness at ${wsUrl} is not reachable. Start everything with npm run dev.`);
  return ((await res.json()) as { address: string }).address;
};

const operators: Operator[] = await Promise.all(
  WITNESS_URLS.map(async (witnessUrl, i) => ({
    attestor: makeAttestor(`attestor-${i}`, await witnessAddress(witnessUrl)),
    prover: zkFetchProver({ witnessUrl }),
  })),
);
const sim = await RevenueGateSim.deploy({
  appId: APP_ID,
  tiers: contractTiers(),
  policyHash: zkFetchPolicyHashOf(POLICY),
  // Registry slot 2 is a third operator this demo does not run.
  registryKeys: [
    ...operators.map((o) => o.attestor.publicKey),
    makeAttestor('attestor-2', `0x${'00'.repeat(20)}`).publicKey,
  ],
});

// Per-run secret behind default names and holder secrets.
const RUN_SECRET = randomBytes(32);
const mac = (purpose: string, value: string) =>
  createHmac('sha256', RUN_SECRET).update(`${purpose}:${value}`).digest('hex');

/** Default public name: stable per account for this run, not traceable to the id. */
const defaultName = (account: string) => `Business ${mac('name', account).slice(0, 4)}`;

/**
 * The holder secret stands in for the key a business's own wallet would keep:
 * one per account, so it can update its offer and nobody else can take its name.
 */
const holderSecretFor = (account: string) => Buffer.from(mac('holder', account), 'hex');

/**
 * The business in use, held only in this process's memory. `signedIn` is set
 * only when someone completes Stripe's Connect page; until then nothing can be
 * created or paid.
 */
const session: { signedIn?: boolean; account?: string; name?: string; display?: string } = {};
const requireSignedIn = () => {
  if (!session.signedIn) throw new Error('Connect with Stripe first');
};

const asBusiness = (account: string): StripeAuth => ({ key: platformKey, account });

type StripeAccount = {
  id: string;
  charges_enabled?: boolean;
  settings?: { dashboard?: { display_name?: string | null } };
  business_profile?: { name?: string | null };
  controller?: { type?: string; requirement_collection?: string };
  requirements?: { currently_due?: string[]; past_due?: string[] };
};
const nameOf = (a: StripeAccount) =>
  a.settings?.dashboard?.display_name || a.business_profile?.name || 'Unnamed account';

/**
 * Whether the demo can fill in this business's details. Stripe only allows that
 * for businesses this platform created (New test business); one made on
 * Stripe's own pages belongs to its owner.
 */
const demoCanFinish = (a: StripeAccount) =>
  a.controller?.type !== 'account' && a.controller?.requirement_collection !== 'stripe';
const usable = (a: StripeAccount) => Boolean(a.charges_enabled) || demoCanFinish(a);
const CANT_USE =
  "That business can't take payments, and the demo can't set it up because the demo didn't create it. Create a new test business, or connect a different one.";

/** Why Stripe won't take test payments on `account` yet, or null if it will. */
const paymentsBlocked = async (account: string): Promise<string | null> => {
  const acct = await stripe<StripeAccount>(asBusiness(account), 'GET', '/v1/account');
  if (acct.charges_enabled) return null;
  if (!demoCanFinish(acct)) return CANT_USE;
  const r = acct.requirements ?? {};
  const due = [...new Set([...(r.past_due ?? []), ...(r.currently_due ?? [])])];
  return `Stripe is still enabling payments on this business${due.length ? `; it still wants ${due.join(', ')}` : ''}.`;
};

/** Switch to an account that has connected to this platform. Stripe refuses otherwise. */
const use = async (account: string) => {
  const acct = await stripe<StripeAccount>(asBusiness(account), 'GET', '/v1/account');
  if (!usable(acct)) throw new Error(CANT_USE);
  Object.assign(session, {
    account,
    name: defaultName(account),
    display: nameOf(acct),
  });
};

const decodeLabel = (bytes: Uint8Array): string =>
  new TextDecoder().decode(bytes.slice(0, bytes.indexOf(0) === -1 ? 32 : bytes.indexOf(0)));

const state = () => ({
  signedIn: Boolean(session.signedIn),
  tiers: TIERS.map((t) => ({
    minRevenue: Number(t.minRevenue),
    maxAdvance: Number(t.maxAdvance),
    feeBps: Number(t.feeBps),
  })),
  business: session.account ? { display: session.display, name: session.name } : null,
  offers: [...sim.ledger().offers].map(([label, offer]) => ({
    name: decodeLabel(label),
    maxAdvance: Number(offer.maxAdvance),
    feeBps: Number(offer.feeBps),
    at: Number(offer.qualifiedAt),
  })),
});

const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
};

/** Error text for the page and the log: Compact asserts unwrapped, account ids removed. */
const reason = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^.*failed assert: /s, '').replace(/acct_[A-Za-z0-9]+/g, 'the account');
};

const routes: Record<string, (req: IncomingMessage) => Promise<unknown>> = {
  'GET /api/state': async () => state(),

  /** Create a new test business at $0, connected to this platform from the start. */
  'POST /api/new': async () => {
    requireSignedIn();
    const created = await createTestBusiness(platformKey, `Test business ${randomBytes(2).toString('hex')}`);
    await use(created.id);
    if (created.missing.length) console.error(`new test business: Stripe still wants ${created.missing.join('; ')}`);
    return state();
  },

  /** Whether Stripe lets the business take test payments yet (about a minute after creation). */
  'GET /api/ready': async () => {
    if (!session.account) return { ready: false };
    const why = await paymentsBlocked(session.account);
    return { ready: !why, why };
  },

  /** Stop using the current business; stay signed in to create or connect another. */
  'POST /api/disconnect': async () => {
    for (const k of ['account', 'name', 'display'] as const) delete session[k];
    return state();
  },

  /** Sign out: forget the session entirely. */
  'POST /api/signout': async () => {
    for (const k of ['signedIn', 'account', 'name', 'display'] as const) delete session[k];
    return state();
  },

  /**
   * Add or refund test payments on the business in use, so its balance can be
   * set from the page. Test mode only: the platform key is a test key and live
   * connections are refused at connect.
   */
  'POST /api/payments': async (req) => {
    requireSignedIn();
    if (!session.account) throw new Error('Choose a business first');
    const body = await readJson(req);
    const dollars = Number(body.dollars);
    if (!Number.isFinite(dollars) || dollars < 1) throw new Error('Enter an amount of at least $1');
    const auth = asBusiness(session.account);
    if (body.action === 'refund') return { refunded: await refundSales(auth, Math.round(dollars * 100)) };
    const why = await paymentsBlocked(session.account);
    if (why) throw new Error(why);
    const { cents, count } = await createSales(auth, dollars);
    return { added: cents, payments: count };
  },

  /** Prove the balance's tier. The figure is never read here. */
  'POST /api/prove': async (req) => {
    if (!session.account || !session.name) throw new Error('Choose a business first');
    const typed = String((await readJson(req)).name ?? '').trim();
    if (typed) {
      label32(typed); // fits the contract's 32 bytes
      session.name = typed;
    }
    const name = session.name;
    const now = Math.floor(Date.now() / 1000);
    let submission: Awaited<ReturnType<typeof collectSubmission>>;
    try {
      submission = await collectSubmission(
        operators,
        {
          url: 'https://api.stripe.com/v1/balance',
          method: 'GET',
          secretHeaders: authHeaders(asBusiness(session.account)),
        },
        // The witnesses must observe inside this window; leave room for the proofs.
        { windowStart: BigInt(now - 5), windowEnd: BigInt(now + 280) },
        holderSecretFor(session.account),
      );
    } catch (error) {
      // Thoth reports only which step failed per attestor, never the witness's
      // own text. Any balance matches the policy ($0 included), so this is a
      // witness or network problem, not a business that doesn't qualify.
      const failures = (error as { failures?: { registryIndex: number; reason: string }[] }).failures ?? [];
      console.error(
        `proof failed: ${failures.map((f) => `attestor ${f.registryIndex} ${f.reason}`).join(', ') || reason(error)}`,
      );
      throw new Error('The witnesses could not attest the balance. Check the npm run dev terminal, then try again.');
    }
    sim.now = Math.floor(Date.now() / 1000);
    const hadOffer = sim.ledger().offers.member(label32(name));
    try {
      await sim.call('qualify', submission.privateState, submission.id, label32(name));
    } catch (error) {
      // Below every tier is an outcome, not an error.
      if (reason(error).startsWith('Revenue below')) return { ...state(), result: 'not-qualified' };
      if (reason(error).startsWith('Label belongs to another business')) {
        throw new Error(`Another business already uses the name "${name}". Pick a different name.`);
      }
      throw error;
    }
    const removed = hadOffer && !sim.ledger().offers.member(label32(name));
    return { ...state(), result: removed ? 'removed' : 'qualified' };
  },
};

/** Connect an existing Stripe account through Stripe's authorize page. */
let pendingState: string | null = null;
const handleOAuth = async (url: URL, res: ServerResponse) => {
  if (url.pathname === '/oauth/start') {
    pendingState = randomBytes(16).toString('hex');
    const authorize = new URL('https://connect.stripe.com/oauth/authorize');
    authorize.searchParams.set('response_type', 'code');
    authorize.searchParams.set('client_id', connectClientId);
    // Stripe allows read_only only for extensions, so platforms ask for read_write.
    authorize.searchParams.set('scope', 'read_write');
    authorize.searchParams.set('always_prompt', 'true');
    authorize.searchParams.set('redirect_uri', REDIRECT_URI);
    authorize.searchParams.set('state', pendingState);
    return redirect(res, authorize.toString());
  }
  const expected = pendingState;
  pendingState = null;
  if (url.searchParams.get('error')) throw new Error(url.searchParams.get('error_description') ?? 'Stripe declined');
  if (!expected || url.searchParams.get('state') !== expected) throw new Error('Connection expired; start again');
  const code = url.searchParams.get('code');
  if (!code) throw new Error('Stripe returned no authorization code');
  const tokenRes = await fetch('https://connect.stripe.com/oauth/token', {
    method: 'POST',
    headers: { authorization: basicAuth(platformKey), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, grant_type: 'authorization_code' }),
  });
  const token = (await tokenRes.json()) as { livemode?: boolean; stripe_user_id?: string; error_description?: string };
  if (!tokenRes.ok || !token.stripe_user_id)
    throw new Error(`Stripe connection failed: ${token.error_description ?? tokenRes.status}`);
  if (token.livemode) throw new Error('This demo only accepts test-mode connections');
  // The person chose this business on Stripe's page, so use it.
  session.signedIn = true;
  const approved = await stripe<StripeAccount>(asBusiness(token.stripe_user_id), 'GET', '/v1/account');
  // A business the demo can't set up isn't used; the page offers New test business.
  if (!usable(approved)) return redirect(res, '/?approved=unusable');
  await use(token.stripe_user_id);
  return redirect(res, '/');
};

const redirect = (res: ServerResponse, location: string) => {
  res.writeHead(302, { location });
  res.end();
};

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  // Everything is inline and same-origin; nothing on the page can call out.
  'content-security-policy':
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

createServer(async (req, res) => {
  // Only this machine, only this page: refuse other hosts (DNS rebinding) and
  // cross-site POSTs.
  if (!ORIGINS.has(`http://${req.headers.host}`)) return void res.writeHead(421).end();
  if (
    req.method === 'POST' &&
    (!ORIGINS.has(req.headers.origin ?? '') || !req.headers['content-type']?.startsWith('application/json'))
  ) {
    return void res.writeHead(403).end();
  }
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  if (req.method === 'GET' && url.pathname.startsWith('/oauth/')) {
    try {
      await handleOAuth(url, res);
    } catch (error) {
      console.error(reason(error));
      redirect(res, `/?error=${encodeURIComponent(reason(error))}`);
    }
    return;
  }
  const route = routes[`${req.method} ${url.pathname}`];
  if (route) {
    try {
      send(res, 200, await route(req));
    } catch (error) {
      console.error(reason(error));
      send(res, 400, { error: reason(error) });
    }
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, PAGE_HEADERS);
    res.end(await readFile(new URL('./public/index.html', import.meta.url)));
    return;
  }
  res.writeHead(404).end();
}).listen(PORT, HOST, () => {
  console.log(`attestors: ${operators.map((o, i) => `${o.attestor.id} -> ${WITNESS_URLS[i]}`).join(', ')}`);
  console.log(`revenue proof demo on http://localhost:${PORT}`);
});
