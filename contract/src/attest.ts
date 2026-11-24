// zkFetch attestors with Jubjub keys, the signature scheme Thoth's
// attestor_registry verifies in-circuit.
import {
  CompactTypeField,
  CompactTypeVector,
  type JubjubPoint,
  type JubjubSchnorrSignature,
  jubjubSchnorrSign,
  jubjubSchnorrVerifyingKey,
  sampleJubjubSchnorrSk,
} from '@midnight-ntwrk/compact-runtime';
import type { KeyPair } from '@thoth/attestor';
import { zkFetchAttestor } from '@thoth/zk-tls/attestor';
import type { ZkFetchProver } from '@thoth/zk-tls/client';

/** A Jubjub key pair that signs the flat message the registry verifies; fresh unless `sk` is given. */
const jubjubKeyPair = (sk: bigint = sampleJubjubSchnorrSk()): KeyPair<JubjubPoint, JubjubSchnorrSignature> => ({
  publicKey: jubjubSchnorrVerifyingKey(sk),
  signer: {
    sign: (message: readonly bigint[]) =>
      jubjubSchnorrSign(new CompactTypeVector(message.length, CompactTypeField), [...message], sk),
  },
});

/**
 * An attestor that trusts the witness at `witnessAddress`. Pass `sk` to keep
 * the same key across processes (a deployed contract pins the key).
 */
export const makeAttestor = (id: string, witnessAddress: string, sk?: bigint) =>
  zkFetchAttestor({ id, keyPair: jubjubKeyPair(sk), witnessAddress });

/** One attestor and the prover that fetches through the witness it trusts. */
export type Operator = {
  attestor: ReturnType<typeof makeAttestor>;
  prover: ZkFetchProver;
};
