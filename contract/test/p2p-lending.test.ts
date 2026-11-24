// P2P lending end to end in the Compact runtime: test-key witnesses sign what
// Stripe would disclose, real zkFetch attestors sign the claims, and the
// contract runs without a network. Token movements are not settled here (the
// runtime does not balance unshielded transfers); `npm run e2e` covers them.
import { randomBytes } from 'node:crypto';
import {
  type ChargedState,
  type CircuitResults,
  createCircuitContext,
  createConstructorContext,
  dummyContractAddress,
  type StateValue,
} from '@midnight-ntwrk/compact-runtime';
import type { ZkFetchPolicy } from '@thoth/zk-tls';
import type { ZkFetchRequest } from '@thoth/zk-tls/client';
import { describe, expect, it } from 'vitest';
import { makeAttestor, type Operator } from '../src/attest.js';
import {
  APP_ID,
  collectClaim,
  DEBIT_POLICY,
  entitlement,
  type LendingClaim,
  LINK_POLICY,
  newLoanId,
  PAYOUT_POLICY,
  policyHashes,
} from '../src/lending.js';
import { Contract, ledger } from '../src/managed/p2p_lending/contract/index.js';
import { emptyPrivateState as empty, type LendingPrivateState, lendingWitnesses } from '../src/witnesses.js';
import { testWitness } from './test-witness.js';

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
const GRACE = 600;
const OPERATOR = randomBytes(32);
const witnesses = ['33', '44'].map((b) => testWitness(`0x${b.repeat(32)}`));
const attestors = witnesses.map((w, i) => makeAttestor(`attestor-${i}`, w.address));
const registryKeys = [...attestors.map((a) => a.publicKey), makeAttestor('spare', `0x${'00'.repeat(20)}`).publicKey];

const contract = new Contract<LendingPrivateState>(
  lendingWitnesses({
    appId: APP_ID,
    policyHashes: policyHashes(),
    registryKeys,
    operator: OPERATOR,
    stablecoin: new Uint8Array(32).fill(7),
    graceSeconds: BigInt(GRACE),
    minPayoutAge: BigInt(2 * DAY),
  }),
);

type Circuit = keyof typeof contract.circuits;
/** A circuit's arguments after the context. */
type CircuitArgs<K extends Circuit> = (typeof contract.circuits)[K] extends (
  context: never,
  ...rest: infer R
) => unknown
  ? R
  : never;

const deploy = async () => {
  let state: StateValue | ChargedState = (
    await contract.initialState(createConstructorContext(empty(), '0'.repeat(64)))
  ).currentContractState.data;
  const sim = {
    now: NOW + 30,
    call: async <K extends Circuit>(name: K, ps: LendingPrivateState, ...args: CircuitArgs<K>) => {
      const ctx = createCircuitContext({
        circuitId: name,
        contractAddress: dummyContractAddress(),
        coinPublicKeyOrZswapState: '0'.repeat(64),
        contractState: state,
        privateState: ps,
        time: sim.now,
      });
      const circuit = contract.circuits[name] as unknown as (
        context: typeof ctx,
        ...rest: CircuitArgs<K>
      ) => Promise<CircuitResults<LendingPrivateState, unknown>>;
      const res = await circuit(ctx, ...args);
      state = res.context.callContext.currentQueryContext.state;
    },
    ledger: () => ledger(state),
  };
  return sim;
};

/** A claim whose witnesses disclose `values` under `policy`. */
const attest = (policy: ZkFetchPolicy, values: Record<string, string>, holderSecret: Uint8Array) => {
  const operators: Operator[] = witnesses.map((w, i) => ({
    attestor: attestors[i] as Operator['attestor'],
    prover: {
      prove: (r: ZkFetchRequest) =>
        w.sign({
          values,
          timestampS: NOW,
          parameters: {
            url: r.url,
            method: 'GET',
            body: '',
            responseMatches: policy.responseMatches,
            responseRedactions: policy.responseRedactions,
          },
          context: r.context,
        }),
    },
  }));
  return collectClaim(operators, policy, { url: 'https://api.stripe.com/v1/x', method: 'GET' }, holderSecret, {
    windowStart: BigInt(NOW - 30),
    windowEnd: BigInt(NOW + 30),
  });
};

const ACCT = 'acct_1TestMerchantAaaa';
const BANK = 'ba_1TestBankAaaaaaaaaaaaaa';
const link = (holder: Uint8Array, bank = BANK, account = ACCT) => attest(LINK_POLICY, { bank, account }, holder);
const payout = (holder: Uint8Array, n: number, amount: number, ageDays: number, bank = BANK) =>
  attest(
    PAYOUT_POLICY,
    {
      payout: `po_1TestPayout${String(n).padStart(13, '0')}`,
      amount: String(amount),
      created: String(NOW - ageDays * DAY),
      bank,
    },
    holder,
  );
const debit = (holder: Uint8Array, n: number, amount: number, loan: string, account = ACCT) =>
  attest(
    DEBIT_POLICY,
    {
      debit: `py_1TestDebit${String(n).padStart(14, '0')}`,
      amount: String(amount),
      created: String(NOW),
      loan,
      account,
    },
    holder,
  );

const submit = (
  sim: Awaited<ReturnType<typeof deploy>>,
  circuit: 'linkBank' | 'recordPayout' | 'recordRepayment',
  c: LendingClaim,
) => sim.call('submitClaim', c.privateState).then(() => sim.call(circuit, c.privateState, c.id));

/** A merchant with a linked bank account and $2,500 of recorded payouts. */
const merchant = async (sim: Awaited<ReturnType<typeof deploy>>) => {
  const holder = randomBytes(32);
  const l = await link(holder);
  await submit(sim, 'linkBank', l);
  await submit(sim, 'recordPayout', await payout(holder, 1, 100_000, 3));
  await submit(sim, 'recordPayout', await payout(holder, 2, 150_000, 10));
  return { holder, link: l };
};

const request = (
  sim: Awaited<ReturnType<typeof deploy>>,
  m: { link: LendingClaim },
  principal: number,
  fundBy = NOW + DAY,
) => {
  const loan = newLoanId();
  return sim
    .call(
      'requestLoan',
      m.link.privateState,
      m.link.id,
      loan.bytes,
      BigInt(principal),
      BigInt(principal + 10_000),
      BigInt(fundBy),
      BigInt(NOW + 90 * DAY),
    )
    .then(() => loan);
};

describe('payout registry', () => {
  it('links a bank account and sums its payouts', async () => {
    const sim = await deploy();
    await merchant(sim);
    expect([...sim.ledger().merchants].map(([, m]) => m.unused)).toEqual([250_000n]);
  });

  it('refuses a payout twice, too recent, too old, or to an unlinked bank', async () => {
    const sim = await deploy();
    const { holder } = await merchant(sim);
    // A fresh holder gets a fresh Thoth nullifier, so only the contract's own payout set stops this.
    await expect(submit(sim, 'recordPayout', await payout(randomBytes(32), 1, 100_000, 3))).rejects.toThrow(
      'Payout already counted',
    );
    await expect(submit(sim, 'recordPayout', await payout(holder, 3, 5_000, 1))).rejects.toThrow('Payout too recent');
    await expect(submit(sim, 'recordPayout', await payout(holder, 4, 5_000, 91))).rejects.toThrow('Payout too old');
    await expect(
      submit(sim, 'recordPayout', await payout(holder, 5, 5_000, 3, 'ba_1OtherBankAaaaaaaaaaaaa')),
    ).rejects.toThrow('Bank account not linked');
  });

  it('refuses a payout claim submitted as a link', async () => {
    const sim = await deploy();
    const holder = randomBytes(32);
    await expect(submit(sim, 'linkBank', await payout(holder, 9, 1, 3))).rejects.toThrow('Not a link claim');
  });
});

describe('loans', () => {
  it('caps a loan at half the unused payouts, and a loan uses twice its principal of them', async () => {
    const sim = await deploy();
    const m = await merchant(sim);
    const unused = () => [...sim.ledger().merchants].map(([, x]) => x.unused);
    await expect(request(sim, m, 125_001)).rejects.toThrow('Above the credit limit');
    await request(sim, m, 100_000);
    expect(unused()).toEqual([50_000n]);
    await expect(request(sim, m, 25_001)).rejects.toThrow('Above the credit limit');
    await request(sim, m, 25_000);
    expect(unused()).toEqual([0n]);
    await expect(request(sim, m, 1)).rejects.toThrow('Above the credit limit');
  });

  it('refuses a loan requested by anyone but the merchant', async () => {
    const sim = await deploy();
    const m = await merchant(sim);
    const intruder = { ...m.link, privateState: { ...m.link.privateState, holderSecret: randomBytes(32) } };
    await expect(request(sim, { link: intruder }, 50_000)).rejects.toThrow('Claim not bound to caller');
  });

  it('funds from two lenders, counts proven repayments, covers a shortfall from the bond, and pays shares', async () => {
    const sim = await deploy();
    const m = await merchant(sim);
    const loan = await request(sim, m, 100_000);
    const [a, b] = [randomBytes(32), randomBytes(32)];
    await sim.call('fund', empty(), loan.bytes, 60_000n, a);
    await expect(sim.call('fund', empty(), loan.bytes, 50_000n, b)).rejects.toThrow('Over the principal');
    await sim.call('fund', empty(), loan.bytes, 40_000n, b);
    expect(sim.ledger().loans.lookup(loan.bytes).active).toBe(true);
    await expect(sim.call('fund', empty(), loan.bytes, 1n, b)).rejects.toThrow('Loan already funded');

    const op = randomBytes(32);
    await submit(sim, 'recordRepayment', await debit(op, 1, 55_000, loan.text));
    await expect(submit(sim, 'recordRepayment', await debit(randomBytes(32), 1, 55_000, loan.text))).rejects.toThrow(
      'Debit already counted',
    );
    await expect(
      submit(sim, 'recordRepayment', await debit(op, 2, 5_000, loan.text, 'acct_1SomeoneElseAaaa')),
    ).rejects.toThrow('Debit from another account');

    await sim.call('postBond', empty(), 20_000n);
    await sim.call('remit', empty(), loan.bytes, 30_000n);
    await expect(sim.call('slash', empty(), loan.bytes)).rejects.toThrow('Grace period not over');
    sim.now = NOW + GRACE + 60;
    await sim.call('slash', empty(), loan.bytes);
    const l = sim.ledger().loans.lookup(loan.bytes);
    expect([sim.ledger().collections.lookup(loan.bytes).collected, l.remitted, sim.ledger().bond]).toEqual([
      55_000n,
      50_000n,
      0n,
    ]);

    const share = entitlement(l.remitted, 60_000n, 100_000n);
    await expect(sim.call('claim', empty(), loan.bytes, a, share + 1n)).rejects.toThrow('Claim above share');
    await expect(sim.call('claim', empty(), loan.bytes, a, share - 1n)).rejects.toThrow('Claim below share');
    await sim.call('claim', empty(), loan.bytes, a, share);
    await expect(sim.call('claim', empty(), loan.bytes, a, share)).rejects.toThrow('Nothing to claim');
    await sim.call('claim', empty(), loan.bytes, b, entitlement(l.remitted, 40_000n, 100_000n));
  });

  it('refunds lenders of a loan that did not fill', async () => {
    const sim = await deploy();
    const m = await merchant(sim);
    const loan = await request(sim, m, 100_000, NOW + 600);
    const a = randomBytes(32);
    await sim.call('fund', empty(), loan.bytes, 30_000n, a);
    await expect(sim.call('refund', empty(), loan.bytes, a)).rejects.toThrow('Funding still open');
    sim.now = NOW + 700;
    await expect(sim.call('fund', empty(), loan.bytes, 1n, a)).rejects.toThrow('Funding closed');
    await sim.call('refund', empty(), loan.bytes, a);
    await expect(sim.call('refund', empty(), loan.bytes, a)).rejects.toThrow('Nothing to refund');
  });
});
