// The revenue gate end to end without a network: two test-key witnesses sign
// what a Stripe report would disclose, two zkFetch attestors sign the claim
// with Jubjub keys, and the contract runs in the Compact runtime.
import { zkFetchPolicyHashOf } from '@thoth/zk-tls';
import type { ZkFetchRequest } from '@thoth/zk-tls/client';
import { describe, expect, it } from 'vitest';
import { collectSubmission, label32, makeAttestor, type Operator } from '../src/attest.js';
import { APP_ID, contractTiers, POLICY, TIERS } from '../src/policy.js';
import { RevenueGateSim } from '../src/simulator.js';
import { testWitness } from './test-witness.js';

const NOW = Math.floor(Date.now() / 1000);
const request: ZkFetchRequest = { url: 'https://api.stripe.com/v1/balance', method: 'GET' };

/** What a witness discloses for a balance of `dollars`: the amount in cents. */
const disclosed = (dollars: string): string => String(Math.round(Number(dollars) * 100));

/** The claim value the contract sees, in cents. */
const claimed = (dollars: string): bigint => BigInt(Math.round(Number(dollars) * 100));

/** Two operators whose witnesses report `net` and `currency` for the activity row. */
const operatorsReporting = (net: string, currency = 'usd'): Operator[] =>
  ['33', '44'].map((byte, i) => {
    const witness = testWitness(`0x${byte.repeat(32)}`);
    return {
      attestor: makeAttestor(`attestor-${i}`, witness.address),
      prover: {
        prove: (proved: ZkFetchRequest) =>
          witness.sign({
            values: { net: disclosed(net), currency },
            timestampS: NOW,
            parameters: {
              url: proved.url,
              method: proved.method ?? 'GET',
              body: '',
              responseMatches: POLICY.responseMatches,
              responseRedactions: POLICY.responseRedactions,
            },
            context: proved.context,
          }),
      },
    };
  });

const setup = async (net: string, currency?: string) => {
  const operators = operatorsReporting(net, currency);
  const submission = await collectSubmission(operators, request, {
    windowStart: BigInt(NOW - 30),
    windowEnd: BigInt(NOW + 30),
  });
  const sim = await RevenueGateSim.deploy({
    appId: APP_ID,
    tiers: contractTiers(),
    policyHash: zkFetchPolicyHashOf(POLICY),
    // Slot 2 is pinned to an operator this app does not query.
    registryKeys: [
      ...operators.map((o) => o.attestor.publicKey),
      makeAttestor('spare', '0x' + '00'.repeat(20)).publicKey,
    ],
  });
  sim.now = NOW + 30;
  return { sim, submission };
};

/** One deployment and fixed attestors, proving any number of claims against it. */
const harness = async () => {
  const witnesses = ['33', '44'].map((byte) => testWitness(`0x${byte.repeat(32)}`));
  const attestors = witnesses.map((w, i) => makeAttestor(`attestor-${i}`, w.address));
  const sim = await RevenueGateSim.deploy({
    appId: APP_ID,
    tiers: contractTiers(),
    policyHash: zkFetchPolicyHashOf(POLICY),
    registryKeys: [...attestors.map((a) => a.publicKey), makeAttestor('spare', '0x' + '00'.repeat(20)).publicKey],
  });
  sim.now = NOW + 30;
  const prove = async (net: string, holderSecret: Uint8Array, label: string) => {
    const operators: Operator[] = witnesses.map((witness, i) => ({
      attestor: attestors[i]!,
      prover: {
        prove: (proved: ZkFetchRequest) =>
          witness.sign({
            values: { net: disclosed(net), currency: 'usd' },
            timestampS: NOW,
            parameters: {
              url: proved.url,
              method: proved.method ?? 'GET',
              body: '',
              responseMatches: POLICY.responseMatches,
              responseRedactions: POLICY.responseRedactions,
            },
            context: proved.context,
          }),
      },
    }));
    const submission = await collectSubmission(
      operators,
      request,
      { windowStart: BigInt(NOW - 30), windowEnd: BigInt(NOW + 30) },
      holderSecret,
    );
    await sim.call('qualify', submission.privateState, submission.id, label32(label));
  };
  return { sim, prove };
};

describe('revenue gate', () => {
  it.each([
    ['150000.00', TIERS[2]],
    ['250000.00', TIERS[1]],
    ['999999.49', TIERS[1]],
    ['2400000.00', TIERS[0]],
  ])('prices net activity of %s at the matching tier', async (net, tier) => {
    const { sim, submission } = await setup(net);
    expect(submission.claim.values).toEqual([claimed(net)]);
    await sim.call('qualify', submission.privateState, submission.id, label32('Acme Bakery'));
    const offer = sim.ledger().offers.lookup(label32('Acme Bakery'));
    expect(offer.maxAdvance).toBe(tier.maxAdvance);
    expect(offer.feeBps).toBe(tier.feeBps);
  });

  it('stores the offer and not the revenue figure', async () => {
    const { sim, submission } = await setup('150000.00');
    await sim.call('qualify', submission.privateState, submission.id, label32('Acme Bakery'));
    const offer = sim.ledger().offers.lookup(label32('Acme Bakery'));
    expect(Object.keys(offer).sort()).toEqual(['feeBps', 'maxAdvance', 'qualifiedAt']);
  });

  it('rejects net activity below the lowest tier', async () => {
    const { sim, submission } = await setup('99999.49');
    await expect(sim.call('qualify', submission.privateState, submission.id, label32('Small Shop'))).rejects.toThrow(
      'Revenue below the lowest tier',
    );
  });

  it('decides a $0 balance is below the lowest tier', async () => {
    const { sim, submission } = await setup('0.00');
    await expect(sim.call('qualify', submission.privateState, submission.id, label32('New Shop'))).rejects.toThrow(
      'Revenue below the lowest tier',
    );
  });

  it('rejects a currency other than USD', async () => {
    const { sim, submission } = await setup('150000.00', 'eur');
    await expect(sim.call('qualify', submission.privateState, submission.id, label32('Euro Shop'))).rejects.toThrow(
      'Currency is not USD',
    );
  });

  it('replaces the offer when the same business proves again, up and down', async () => {
    const { sim, prove } = await harness();
    const business = new Uint8Array(32).fill(7);
    await prove('150000.00', business, 'Acme Bakery');
    expect(sim.ledger().offers.lookup(label32('Acme Bakery')).maxAdvance).toBe(TIERS[2].maxAdvance);
    await prove('1200000.00', business, 'Acme Bakery');
    expect(sim.ledger().offers.lookup(label32('Acme Bakery')).maxAdvance).toBe(TIERS[0].maxAdvance);
    await prove('260000.00', business, 'Acme Bakery');
    expect(sim.ledger().offers.lookup(label32('Acme Bakery')).maxAdvance).toBe(TIERS[1].maxAdvance);
  });

  it('removes the offer when revenue falls below the lowest tier', async () => {
    const { sim, prove } = await harness();
    const business = new Uint8Array(32).fill(7);
    await prove('150000.00', business, 'Acme Bakery');
    await prove('40000.00', business, 'Acme Bakery');
    expect(sim.ledger().offers.member(label32('Acme Bakery'))).toBe(false);
  });

  it('refuses another business replacing an offer under the same label', async () => {
    const { sim, prove } = await harness();
    await prove('150000.00', new Uint8Array(32).fill(7), 'Acme Bakery');
    await expect(prove('1200000.00', new Uint8Array(32).fill(8), 'Acme Bakery')).rejects.toThrow(
      'Label belongs to another business',
    );
    expect(sim.ledger().offers.lookup(label32('Acme Bakery')).maxAdvance).toBe(TIERS[2].maxAdvance);
  });

  it('rejects the same observation twice', async () => {
    const { sim, submission } = await setup('150000.00');
    await sim.call('qualify', submission.privateState, submission.id, label32('Acme Bakery'));
    await expect(sim.call('qualify', submission.privateState, submission.id, label32('Acme Again'))).rejects.toThrow(
      'Observation replay',
    );
  });

  it('rejects signatures from attestors the contract did not pin', async () => {
    const { submission } = await setup('150000.00');
    const other = await RevenueGateSim.deploy({
      appId: APP_ID,
      tiers: contractTiers(),
      policyHash: zkFetchPolicyHashOf(POLICY),
      registryKeys: [0, 1, 2].map((i) => makeAttestor(`other-${i}`, '0x' + '00'.repeat(20)).publicKey),
    });
    other.now = NOW + 30;
    await expect(other.call('qualify', submission.privateState, submission.id, label32('Acme Bakery'))).rejects.toThrow(
      'Insufficient valid signatures',
    );
  });
});
