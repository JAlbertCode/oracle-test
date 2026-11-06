// The live-balance policy through Reclaim's own client redaction and witness
// check (see receipt.ts), on the JSON shape `GET /v1/balance` returns.
import { zkFetchPolicySchema } from '@thoth/zk-tls';
import { describe, expect, it } from 'vitest';
import { POLICY as BALANCE_POLICY } from '../contract/src/policy.js';
import { engine, httpResponse, roundTrip } from './receipt.js';

const balance = (availableCents: number, currency = 'usd', pendingCents = 0) =>
  JSON.stringify(
    {
      object: 'balance',
      available: [{ amount: availableCents, currency, source_types: { card: availableCents } }],
      connect_reserved: [{ amount: 0, currency }],
      livemode: false,
      pending: [{ amount: pendingCents, currency, source_types: { card: pendingCents } }],
    },
    null,
    2,
  );

const rules = BALANCE_POLICY as never;

describe('balance policy', () => {
  it('is a valid zkFetch policy', () => {
    expect(zkFetchPolicySchema.safeParse(BALANCE_POLICY).success).toBe(true);
  });

  it.each([
    [104_512_345, '104512345'],
    [25_000_000, '25000000'],
    [100, '100'],
    [0, '0'],
  ])('reveals only the available entry and extracts the amount in cents from %i', async (cents, extractedCents) => {
    await new Promise((r) => setTimeout(r, 300)); // let attestor-core settle its regex engine
    const { revealed, extracted } = roundTrip(httpResponse(balance(cents, 'usd', 777_00), 'application/json'), rules);
    expect(extracted).toEqual({ net: extractedCents, currency: 'usd' });
    expect(revealed).toContain(`"amount": ${cents},`);
    expect(revealed).not.toContain('77700'); // pending stays hidden
    expect(revealed).not.toContain('livemode');
    console.log(`engine ${await engine()}: ${revealed.replace(/\*+/g, '*').replace(/\s+/g, ' ')}`);
  });

  it('does not match a response without an available entry', () => {
    const empty = JSON.stringify({ object: 'balance', available: [], livemode: false, pending: [] }, null, 2);
    expect(() => roundTrip(httpResponse(empty, 'application/json'), rules)).toThrow();
  });

  it('extracts a non-USD currency for the contract to refuse', () => {
    expect(roundTrip(httpResponse(balance(500_000_00, 'eur'), 'application/json'), rules).extracted.currency).toBe(
      'eur',
    );
  });
});
