// The zkFetch policy every attestor enforces, and the contract's deploy-time
// values. The contract seals zkFetchPolicyHashOf(POLICY), so changing a rule
// here needs a new deployment.
import { createHash } from 'node:crypto';
import type { ZkFetchPolicy } from '@thoth/zk-tls';

/**
 * Stripe's live balance (`GET https://api.stripe.com/v1/balance`): the first
 * `available` entry's amount and currency. The witness reveals only those two
 * fields; everything else in the response stays redacted. `net` is the amount
 * in cents, so any balance matches, $0 included, and the contract decides
 * whether it qualifies.
 *
 * On a test account (test cards settle at once, no payouts) the available
 * balance equals sales less refunds (the platform pays Stripe's fees on the
 * demo's test businesses). On a real business payouts reduce it,
 * so production would prove revenue from a report instead.
 */
export const POLICY: ZkFetchPolicy = {
  allowedHosts: ['api.stripe.com'],
  bodyPolicy: 'ignored',
  slots: [
    { slot: 0, name: 'net', parse: 'int' },
    { slot: 1, name: 'currency', parse: 'bytes', length: 3 },
  ],
  responseMatches: [
    {
      type: 'regex',
      value: '"available":\\s*\\[\\s*\\{\\s*"amount":\\s*(?<net>[0-9]+),\\s*"currency":\\s*"(?<currency>[a-z]{3})"',
    },
  ],
  responseRedactions: [{ regex: '"available":\\s*\\[\\s*\\{\\s*"amount":\\s*[0-9]+,\\s*"currency":\\s*"[a-z]{3}"' }],
};

/** Numeric slots (#V) and byte slots (#B / 2) in revenue_gate.compact. */
export const VALUE_SLOTS = 1;
export const BYTE_SLOTS = 1;
/** Registry size (#M) and threshold (#N). */
export const REGISTRY_SIZE = 3;
export const THRESHOLD = 2;

/** The 32-byte app id every claim must carry. */
export const APP_ID = new Uint8Array(createHash('sha256').update('oracle-test:revenue-gate:v1').digest());

/**
 * Pricing tiers in dollars, highest first. Revenue at or above `minRevenue`
 * earns up to `maxAdvance` for a flat fee of `feeBps` basis points of the
 * advance. Placeholders for a lender's real underwriting.
 */
export const TIERS = [
  { minRevenue: 1_000_000n, maxAdvance: 150_000n, feeBps: 800n },
  { minRevenue: 250_000n, maxAdvance: 40_000n, feeBps: 1_000n },
  { minRevenue: 100_000n, maxAdvance: 15_000n, feeBps: 1_200n },
] as const;

/** The tiers as the contract compares them: the proven balance is in cents. */
export const contractTiers = () => TIERS.map((t) => ({ ...t, minRevenue: t.minRevenue * 100n }));
