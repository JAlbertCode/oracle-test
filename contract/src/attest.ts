// Collect a 2-of-3 attestment for the revenue policy and shape it into the
// private state `qualify` reads. Used by the tests (test witnesses) and the
// demo server (live Reclaim witnesses).
import { randomBytes } from 'node:crypto';
import {
  CompactTypeField,
  CompactTypeVector,
  type JubjubPoint,
  type JubjubSchnorrSignature,
  jubjubSchnorrSign,
  jubjubSchnorrVerifyingKey,
  sampleJubjubSchnorrSk,
} from '@midnight-ntwrk/compact-runtime';
import { descriptorOf, type KeyPair } from '@thoth/attestor';
import { buildTrustedSet } from '@thoth/client';
import { jubjubVerifier } from '@thoth/client/jubjub';
import { toContractClaim } from '@thoth/core/claim';
import { zkFetchAttestor } from '@thoth/zk-tls/attestor';
import { type ZkFetchProver, type ZkFetchRequest, zkFetchClient } from '@thoth/zk-tls/client';
import { pureCircuits } from './managed/revenue_gate/contract/index.js';
import { APP_ID, BYTE_SLOTS, POLICY, REGISTRY_SIZE, THRESHOLD, VALUE_SLOTS } from './policy.js';
import type { Claim, PrivateState } from './simulator.js';

/** The signature placed in a registry slot nobody signed. It never verifies. */
const EMPTY_SIGNATURE: JubjubSchnorrSignature = {
  announcement: { x: 0n, y: 1n },
  response: 0n,
};

/** A fresh Jubjub key pair that signs the flat message the registry verifies. */
const jubjubKeyPair = (): KeyPair<JubjubPoint, JubjubSchnorrSignature> => {
  const sk = sampleJubjubSchnorrSk();
  return {
    publicKey: jubjubSchnorrVerifyingKey(sk),
    signer: {
      sign: (message: readonly bigint[]) =>
        jubjubSchnorrSign(new CompactTypeVector(message.length, CompactTypeField), [...message], sk),
    },
  };
};

/** Build an attestor that trusts the witness at `witnessAddress`. */
export const makeAttestor = (id: string, witnessAddress: string) =>
  zkFetchAttestor({ id, keyPair: jubjubKeyPair(), witnessAddress });

/** One attestor and the prover that fetches through the witness it trusts. */
export type Operator = {
  attestor: ReturnType<typeof makeAttestor>;
  prover: ZkFetchProver;
};

export type Submission = {
  privateState: PrivateState;
  id: Uint8Array;
  claim: Claim;
};

/**
 * Fetch `request` through every operator's witness, collect THRESHOLD
 * signatures, and lay them out by registry slot. Registry slots follow the
 * order of `operators`; slots past it hold the empty signature.
 */
export const collectSubmission = async (
  operators: Operator[],
  request: ZkFetchRequest,
  window: { windowStart: bigint; windowEnd: bigint },
  /**
   * The business's holder secret. Reuse it to update an offer later: the
   * contract lets only the holder that first claimed a label replace it.
   */
  holderSecret: Uint8Array = randomBytes(32),
): Promise<Submission> => {
  const attestors = operators.map((o) => o.attestor);
  const client = zkFetchClient.init({
    trusted: buildTrustedSet({
      registrySize: REGISTRY_SIZE,
      attestors: attestors.map((attestor, registryIndex) => ({
        attestor: descriptorOf(attestor),
        registryIndex,
      })),
    }),
    verifier: jubjubVerifier,
    // The attestors run in this process. In production each is a separate
    // operator reached over HTTP; see @thoth/client for the transport.
    transport: {
      request: (descriptor, input) => {
        const attestor = attestors.find((a) => a.id === descriptor.id);
        if (!attestor) throw new Error(`unknown attestor ${descriptor.id}`);
        return attestor.attest(input as Parameters<typeof attestor.attest>[0]);
      },
    },
    policy: POLICY,
    appId: APP_ID,
    valueSlots: VALUE_SLOTS,
    byteSlots: BYTE_SLOTS,
    provers: Object.fromEntries(operators.map((o) => [o.attestor.id, o.prover])),
  });

  const { claim, collected } = await client.collect(request, {
    holder: pureCircuits.holderCommitment(holderSecret),
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    expiresAt: Date.now() + 120_000,
    threshold: THRESHOLD,
    attestorTimeoutMs: 50_000,
  });

  const signatures = Array.from(
    { length: REGISTRY_SIZE },
    (_, slot) => collected.find((entry) => entry.registryIndex === slot)?.attestation.signature ?? EMPTY_SIGNATURE,
  ) as JubjubSchnorrSignature[];
  const contractClaim = toContractClaim(claim) as Claim;
  const commitRand = randomBytes(32);
  return {
    privateState: { claim: contractClaim, signatures, commitRand, holderSecret },
    id: pureCircuits.computeId(contractClaim, commitRand),
    claim: contractClaim,
  };
};

/** UTF-8 encode a label and zero-pad it to 32 bytes. */
export const label32 = (label: string): Uint8Array => {
  const bytes = new TextEncoder().encode(label);
  if (bytes.length > 32) throw new Error('label longer than 32 bytes');
  const out = new Uint8Array(32);
  out.set(bytes);
  return out;
};
