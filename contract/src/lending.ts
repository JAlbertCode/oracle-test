// Stripe policies and claim collection for p2p_lending.compact. Three claim
// kinds share one layout (2 numbers, 3 byte values); the policy hash tells the
// contract which kind it is reading.
import { createHash, randomBytes } from 'node:crypto';
import type { JubjubSchnorrSignature } from '@midnight-ntwrk/compact-runtime';
import { descriptorOf } from '@thoth/attestor';
import { buildTrustedSet } from '@thoth/client';
import { jubjubVerifier } from '@thoth/client/jubjub';
import { toContractClaim } from '@thoth/core/claim';
import { type ZkFetchPolicy, zkFetchPolicyHashOf } from '@thoth/zk-tls';
import { type ZkFetchRequest, zkFetchClient } from '@thoth/zk-tls/client';
import type { Operator } from './attest.js';
import { type A_Claim, pureCircuits } from './managed/p2p_lending/contract/index.js';
import type { LendingPrivateState } from './witnesses.js';

const VALUE_SLOTS = 2;
const BYTE_SLOTS = 3;
export const REGISTRY_SIZE = 3;
const THRESHOLD = 2;
export const APP_ID = new Uint8Array(createHash('sha256').update('oracle-test:p2p-lending:v1').digest());

/**
 * Production policies require `"livemode": true`, so Stripe test data is refused.
 * The demo runs on test data and drops that one rule; everything else is identical.
 */
export const LIVE_ONLY = process.env.STRIPE_LIVEMODE === 'true';

const id = (prefix: string) => `${prefix}_[A-Za-z0-9]{1,29}`;
const rule = (pattern: string, group?: string) => ({
  match: { type: 'regex' as const, value: group ? pattern.replace('(', `(?<${group}>`) : pattern },
  redact: { regex: pattern.replace(/\((?!\?)/g, '(?:') },
});
const policy = (slots: ZkFetchPolicy['slots'], rules: ReturnType<typeof rule>[]): ZkFetchPolicy => {
  const all = LIVE_ONLY ? [...rules, rule('"livemode":\\s*true')] : rules;
  return {
    allowedHosts: ['api.stripe.com'],
    bodyPolicy: 'ignored',
    slots,
    responseMatches: all.map((r) => r.match),
    responseRedactions: all.map((r) => r.redact),
  };
};

/** `GET /v1/accounts/{acct}/external_accounts/{ba}`: the bank account and its owner. */
export const LINK_POLICY = policy(
  [
    { slot: 3, name: 'bank', parse: 'bytes' },
    { slot: 4, name: 'account', parse: 'bytes' },
  ],
  [
    rule(`"id":\\s*"(${id('ba')})"`, 'bank'),
    rule(`"account":\\s*"(${id('acct')})"`, 'account'),
    rule('"object":\\s*"bank_account"'),
  ],
);

/** `GET /v1/payouts/{po}`: a paid, card-funded USD payout. */
export const PAYOUT_POLICY = policy(
  [
    { slot: 0, name: 'amount', parse: 'int' },
    { slot: 1, name: 'created', parse: 'int' },
    { slot: 2, name: 'payout', parse: 'bytes' },
    { slot: 3, name: 'bank', parse: 'bytes' },
  ],
  [
    rule(`"id":\\s*"(${id('po')})"`, 'payout'),
    rule('"amount":\\s*([0-9]+)', 'amount'),
    rule('"created":\\s*([0-9]+)', 'created'),
    rule(`"destination":\\s*"(${id('ba')})"`, 'bank'),
    rule('"currency":\\s*"usd"'),
    rule('"source_type":\\s*"card"'),
    rule('"status":\\s*"paid"'),
  ],
);

/** `GET /v1/charges/{py}`: a succeeded USD account debit tagged with its loan id. */
export const DEBIT_POLICY = policy(
  [
    { slot: 0, name: 'amount', parse: 'int' },
    { slot: 1, name: 'created', parse: 'int' },
    { slot: 2, name: 'debit', parse: 'bytes' },
    { slot: 3, name: 'loan', parse: 'bytes', length: 32 },
    { slot: 4, name: 'account', parse: 'bytes' },
  ],
  [
    rule(`"id":\\s*"(${id('py')})"`, 'debit'),
    rule('"amount":\\s*([0-9]+)', 'amount'),
    rule('"created":\\s*([0-9]+)', 'created'),
    rule('"loan":\\s*"([0-9a-f]{32})"', 'loan'),
    rule(`"source":\\s*\\{\\s*"id":\\s*"(${id('acct')})"`, 'account'),
    rule('"currency":\\s*"usd"'),
    rule('"status":\\s*"succeeded"'),
  ],
);

/** The accepted policy hashes, in the order the contract seals them: link, payout, debit. */
export const policyHashes = (): Uint8Array[] =>
  [LINK_POLICY, PAYOUT_POLICY, DEBIT_POLICY].map((p) => zkFetchPolicyHashOf(p));

const EMPTY_SIGNATURE: JubjubSchnorrSignature = { announcement: { x: 0n, y: 1n }, response: 0n };

export type LendingClaim = { privateState: LendingPrivateState; id: Uint8Array; claim: A_Claim };

/** Collect a 2-of-3 claim for one Stripe request under `policy`, bound to `holderSecret`. */
export const collectClaim = async (
  operators: Operator[],
  policy: ZkFetchPolicy,
  request: ZkFetchRequest,
  holderSecret: Uint8Array,
  window: { windowStart: bigint; windowEnd: bigint },
  appId: Uint8Array = APP_ID,
): Promise<LendingClaim> => {
  const attestors = operators.map((o) => o.attestor);
  const client = zkFetchClient.init({
    trusted: buildTrustedSet({
      registrySize: REGISTRY_SIZE,
      attestors: attestors.map((attestor, registryIndex) => ({ attestor: descriptorOf(attestor), registryIndex })),
    }),
    verifier: jubjubVerifier,
    transport: {
      request: (descriptor, input) => {
        const attestor = attestors.find((a) => a.id === descriptor.id);
        if (!attestor) throw new Error(`unknown attestor ${descriptor.id}`);
        return attestor.attest(input as Parameters<typeof attestor.attest>[0]);
      },
    },
    policy,
    appId,
    valueSlots: VALUE_SLOTS,
    byteSlots: BYTE_SLOTS,
    provers: Object.fromEntries(operators.map((o) => [o.attestor.id, o.prover])),
  });
  const { claim, collected } = await client.collect(request, {
    holder: pureCircuits.holderCommitment(holderSecret),
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    expiresAt: Date.now() + 150_000,
    threshold: THRESHOLD,
    attestorTimeoutMs: 60_000,
  });
  const signatures = Array.from(
    { length: REGISTRY_SIZE },
    (_, slot) => collected.find((e) => e.registryIndex === slot)?.attestation.signature ?? EMPTY_SIGNATURE,
  ) as JubjubSchnorrSignature[];
  const contractClaim = toContractClaim(claim) as A_Claim;
  const commitRand = randomBytes(32);
  return {
    privateState: { claim: contractClaim, signatures, commitRand, holderSecret },
    id: pureCircuits.computeId(contractClaim, commitRand),
    claim: contractClaim,
  };
};

/** A loan id: 16 random bytes as 32 lowercase hex characters, the form Stripe metadata carries. */
export const newLoanId = (): { text: string; bytes: Uint8Array } => {
  const text = randomBytes(16).toString('hex');
  return { text, bytes: new TextEncoder().encode(text) };
};

/** floor(remitted * amount / principal): a lender's share of what has been returned. */
export const entitlement = (remitted: bigint, amount: bigint, principal: bigint): bigint =>
  (remitted * amount) / principal;
