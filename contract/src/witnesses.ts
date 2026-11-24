// The lending contract's private state and witnesses. Browser-safe: no Thoth
// or Node imports, so the lender page can use it too.
import type { JubjubPoint, JubjubSchnorrSignature } from '@midnight-ntwrk/compact-runtime';
import type { A_Claim, Witnesses } from './managed/p2p_lending/contract/index.js';

/** The claim being submitted and the caller's holder secret. */
export type LendingPrivateState = {
  claim: A_Claim | null;
  signatures: JubjubSchnorrSignature[];
  commitRand: Uint8Array;
  holderSecret: Uint8Array;
};

/** tUSD has 6 decimals; the contracts count cents, so 1 cent is 10,000 token units. */
export const TOKEN_UNITS_PER_CENT = 10_000n;

/** The private state for calls that open no claim, such as funding or claiming. */
export const emptyPrivateState = (): LendingPrivateState => ({
  claim: null,
  signatures: [],
  commitRand: new Uint8Array(32),
  holderSecret: new Uint8Array(32),
});

/** What the constructor seals at deploy. */
type LendingDeployValues = {
  appId: Uint8Array;
  /** Accepted policy hashes, in order: link, payout, debit. */
  policyHashes: Uint8Array[];
  registryKeys: JubjubPoint[];
  /** The operator's unshielded address (32 bytes). */
  operator: Uint8Array;
  /** The stablecoin's token type (32 bytes). */
  stablecoin: Uint8Array;
  graceSeconds: bigint;
  /** 2 days (172800) in production; a paid payout can still fail. */
  minPayoutAge: bigint;
};

const deployOnly = (): never => {
  throw new Error('deploy-time witness called outside the constructor');
};

/**
 * The contract's witnesses. Pass deploy values to deploy; callers that only
 * call circuits (lenders funding or claiming) can omit them.
 */
export const lendingWitnesses = (deploy?: LendingDeployValues): Witnesses<LendingPrivateState> => ({
  getAttestationWitness: ({ privateState }) => {
    if (!privateState.claim) throw new Error('no claim in the private state');
    return [privateState, [privateState.claim, privateState.signatures, privateState.commitRand]];
  },
  getHolderSecret: ({ privateState }) => [privateState, privateState.holderSecret],
  seedKeys: ({ privateState }) => [privateState, deploy?.registryKeys ?? deployOnly()],
  seedAppId: ({ privateState }) => [privateState, deploy?.appId ?? deployOnly()],
  seedPolicies: ({ privateState }) => [privateState, deploy?.policyHashes ?? deployOnly()],
  seedOperator: ({ privateState }) => [privateState, deploy?.operator ?? deployOnly()],
  seedGrace: ({ privateState }) => [privateState, deploy?.graceSeconds ?? deployOnly()],
  seedStablecoin: ({ privateState }) => [privateState, deploy?.stablecoin ?? deployOnly()],
  seedMinPayoutAge: ({ privateState }) => [privateState, deploy?.minPayoutAge ?? deployOnly()],
});
