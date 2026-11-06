// A witness backed by a local secp256k1 test key: it signs Reclaim claim data
// the way a real witness does, so the attestor's checks run unchanged, but it
// fetches nothing. Copied from Thoth's packages/zk-tls/test/helpers/witness.ts (MIT).
import {
  canonicalStringify,
  createSignDataForClaim,
  getIdentifierFromClaimInfo,
  SelectedServiceSignatureType,
  SIGNATURES,
} from '@reclaimprotocol/attestor-core';
import type { ProviderClaimData, ZkFetchEvidence } from '@thoth/zk-tls';

const scheme = SIGNATURES[SelectedServiceSignatureType];
const OWNER = '0x445541beb656e0f2359cae936fda3c404c409194';

export type Observation = {
  values: Readonly<Record<string, string>>;
  timestampS: number;
  parameters: Readonly<Record<string, unknown>>;
  context?: Readonly<Record<string, unknown>>;
};

export const testWitness = (privateKey: string) => {
  const address = scheme.getAddress(scheme.getPublicKey(privateKey));
  return {
    address,
    sign: async (observation: Observation): Promise<ZkFetchEvidence> => {
      const info = {
        provider: 'http',
        parameters: canonicalStringify(observation.parameters),
        context: canonicalStringify({
          ...observation.context,
          extractedParameters: observation.values,
        }),
      };
      const claim: ProviderClaimData = {
        ...info,
        owner: OWNER,
        timestampS: observation.timestampS,
        identifier: getIdentifierFromClaimInfo(info),
        epoch: 1,
      };
      const signature = await scheme.sign(new TextEncoder().encode(createSignDataForClaim(claim)), privateKey);
      return {
        claim,
        signatureHex: `0x${Buffer.from(signature).toString('hex')}`,
        attestorAddress: address,
      };
    },
  };
};
