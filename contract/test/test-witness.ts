// An offline stand-in for a Reclaim witness, for tests: it signs Reclaim claim
// data with a local secp256k1 key using attestor-core's own signing helpers,
// so Thoth's attestors verify it exactly as they would a live witness's
// evidence. It fetches nothing; the test says what the response disclosed.
import {
  canonicalStringify,
  createSignDataForClaim,
  getIdentifierFromClaimInfo,
  SelectedServiceSignatureType,
  SIGNATURES,
} from '@reclaimprotocol/attestor-core';
import type { ProviderClaimData, ZkFetchEvidence } from '@thoth/zk-tls';

/** What a witness would have seen: the disclosed values, when, and the signed request. */
type Observation = {
  values: Readonly<Record<string, string>>;
  timestampS: number;
  parameters: Readonly<Record<string, unknown>>;
  context?: Readonly<Record<string, unknown>>;
};

export const testWitness = (privateKey: string) => {
  const signer = SIGNATURES[SelectedServiceSignatureType];
  const address = signer.getAddress(signer.getPublicKey(privateKey));

  const sign = async ({ values, timestampS, parameters, context }: Observation): Promise<ZkFetchEvidence> => {
    const provider = 'http';
    const serializedParameters = canonicalStringify(parameters);
    const serializedContext = canonicalStringify({ ...context, extractedParameters: values });
    const claim: ProviderClaimData = {
      provider,
      parameters: serializedParameters,
      context: serializedContext,
      owner: address,
      timestampS,
      identifier: getIdentifierFromClaimInfo({
        provider,
        parameters: serializedParameters,
        context: serializedContext,
      }),
      epoch: 1,
    };
    const signature = await signer.sign(new TextEncoder().encode(createSignDataForClaim(claim)), privateKey);
    return { claim, signatureHex: `0x${Buffer.from(signature).toString('hex')}`, attestorAddress: address };
  };

  return { address, sign };
};
