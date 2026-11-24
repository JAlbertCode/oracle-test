// The lending platform's backend: everything that needs the platform's Stripe
// key, Thoth's Node-only client or the operator wallet. It deploys the
// contracts, onboards a Stripe test merchant, proves its payouts, opens loans,
// and collects repayments from Stripe and returns them to lenders.
//
// State (contract addresses, the merchant's claims, loans) is saved in
// network/.state/<network>/operator.json so a restart picks up where it left off.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ContractState, jubjubSchnorrVerifyingKey, rawTokenType } from '@midnight-ntwrk/compact-runtime';
import { deployContract, findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-js';
import type { ZkFetchPolicy } from '@thoth/zk-tls';
import type { ZkFetchRequest } from '@thoth/zk-tls/client';
import {
  APP_ID,
  collectClaim,
  DEBIT_POLICY,
  type LendingClaim,
  LINK_POLICY,
  LIVE_ONLY,
  newLoanId,
  PAYOUT_POLICY,
  policyHashes,
} from '../contract/src/lending.js';
import type * as Lending from '../contract/src/managed/p2p_lending/contract/index.js';
import type * as Tusd from '../contract/src/managed/tusd/contract/index.js';
import {
  emptyPrivateState,
  type LendingPrivateState,
  lendingWitnesses,
  TOKEN_UNITS_PER_CENT,
} from '../contract/src/witnesses.js';
import { attestorSecrets, operators } from './attestors.js';
import { BUILD_DIR, makeProviders, STATE_DIR } from './providers.js';
import { authHeaders, payoutBank, requireTestKey, salesAndPayout, stripe, testBusiness } from './stripe.js';
import { NETWORK, type WalletContext } from './wallet.js';

const PRIVATE_STATE_ID = 'p2pLending';
const TUSD_DOMAIN = 'oracle-test:tUSD';
/** The operator's own tUSD for the bond and for returning collected repayments. */
const OPERATOR_FLOAT = 1_000_000_00n;
const BOND = 2_000_00n;
const GRACE_SECONDS = 600n;

/**
 * Hashes of the Midnight transactions behind a record, for the page to link to an explorer. A Stripe claim goes
 * on chain twice: `verified` checks the attestors' signatures (submitClaim), `recorded` applies the claim.
 */
type Txs = { verified?: string; recorded?: string; returned?: string; opened?: string };

/** `tooRecent`: proven, but younger than the contract's minimum payout age, so not counted yet. */
type Payout = { id: string; cents: bigint; recorded: boolean; tooRecent?: boolean; txs?: Txs };
type Repayment = {
  debit: string;
  cents: bigint;
  claim?: LendingClaim;
  recorded: boolean;
  remitted: boolean;
  txs?: Txs;
};
type LoanRecord = { text: string; principal: bigint; repayments: Repayment[]; txs?: Txs };

/** The hash of the transaction a finished contract call landed in. */
const txHash = (r: { public: { txHash: string } }) => r.public.txHash;

interface OperatorState {
  tusd?: string;
  lending?: string;
  funded?: boolean;
  merchant?: {
    account: string;
    bank: string;
    holder: Uint8Array;
    link?: LendingClaim;
    linked: boolean;
    txs?: Txs;
    payouts: Payout[];
  };
  loans: LoanRecord[];
}

/** JSON that keeps bigints and byte arrays. */
const dump = (v: unknown) =>
  JSON.stringify(v, (_k, x) =>
    typeof x === 'bigint' ? { $n: x.toString() } : x instanceof Uint8Array ? { $b: Buffer.from(x).toString('hex') } : x,
  );
const load = (s: string): OperatorState =>
  JSON.parse(s, (_k, x) => {
    if (!x || typeof x !== 'object') return x;
    if ('$n' in x) return BigInt(x.$n);
    if ('$b' in x) return new Uint8Array(Buffer.from(x.$b, 'hex'));
    if (x.type === 'Buffer' && Array.isArray(x.data)) return new Uint8Array(x.data); // a Buffer serializes itself first
    return x;
  });

const pad32 = (text: string): Uint8Array => {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(text));
  return out;
};

type LendingCircuit = keyof Lending.ProvableCircuits<LendingPrivateState>;
type TusdCircuit = keyof Tusd.ProvableCircuits<LendingPrivateState>;

/** Progress for the caller, one line per step. */
export type Report = (message: string) => void;

/** `name` picks the state file, so separate runs (the page, the headless run) keep separate deployments. */
export const createOperator = async (ctx: WalletContext, name = 'operator') => {
  const STATE_FILE = path.join(STATE_DIR, `${name}.json`);
  const key = requireTestKey(process.env.STRIPE_SECRET_KEY);
  if (LIVE_ONLY) throw new Error('STRIPE_LIVEMODE=true would refuse the Stripe test data this example uses');
  const state: OperatorState = existsSync(STATE_FILE) ? load(readFileSync(STATE_FILE, 'utf8')) : { loans: [] };
  const save = () => writeFileSync(STATE_FILE, dump(state), { mode: 0o600 });
  const me = Buffer.from(ctx.unshieldedKeystore.getAddress(), 'hex');
  const sks = attestorSecrets();
  const ops = await operators(sks);

  // Claims are read-only Stripe GETs, so a round where an attestor's connection stalls is safe to retry.
  const attest = async (policy: ZkFetchPolicy, request: ZkFetchRequest, holder: Uint8Array) => {
    for (let attempt = 1; ; attempt++) {
      const now = Math.floor(Date.now() / 1000);
      try {
        return await collectClaim(ops, policy, request, holder, {
          windowStart: BigInt(now - 5),
          windowEnd: BigInt(now + 280),
        });
      } catch (e) {
        if ((e as { reason?: unknown }).reason !== 'threshold' || attempt === 3) throw e;
      }
    }
  };

  const tusdArtifacts = path.join(BUILD_DIR, 'tusd');
  const tusdCompiled = CompiledContract.make<Tusd.Contract<LendingPrivateState>>(
    'tusd',
    ((await import(path.join(tusdArtifacts, 'contract', 'index.js'))) as typeof Tusd).Contract<LendingPrivateState>,
  ).pipe(CompiledContract.withVacantWitnesses, CompiledContract.withCompiledFileAssets(tusdArtifacts));
  const tusdProviders = makeProviders<TusdCircuit, 'tusd', LendingPrivateState>(ctx, {
    contract: 'tusd',
    privateStateId: 'tusd',
  });

  const lendingArtifacts = path.join(BUILD_DIR, 'p2p_lending');
  const generated = (await import(path.join(lendingArtifacts, 'contract', 'index.js'))) as typeof Lending;
  const providers = makeProviders<LendingCircuit, typeof PRIVATE_STATE_ID, LendingPrivateState>(ctx, {
    contract: 'p2p_lending',
    privateStateId: PRIVATE_STATE_ID,
  });
  const stablecoinOf = (tusdAddress: string) =>
    Buffer.from(rawTokenType(Buffer.from(pad32(TUSD_DOMAIN)), tusdAddress), 'hex');
  const lendingCompiled = (tusdAddress: string) =>
    CompiledContract.make<Lending.Contract<LendingPrivateState>>(
      'p2p_lending',
      generated.Contract<LendingPrivateState>,
    ).pipe(
      CompiledContract.withWitnesses(
        lendingWitnesses({
          appId: APP_ID,
          policyHashes: policyHashes(),
          registryKeys: sks.map(jubjubSchnorrVerifyingKey),
          operator: me,
          stablecoin: stablecoinOf(tusdAddress),
          graceSeconds: GRACE_SECONDS,
          minPayoutAge: 0n, // test payouts count at once; about 4 days in production
        }),
      ),
      CompiledContract.withCompiledFileAssets(lendingArtifacts),
    );

  /** Deploy both contracts and fund the operator's float and bond, once. */
  const ensureDeployed = async (report: Report) => {
    if (!state.tusd) {
      report('Deploying the test stablecoin');
      const d = await deployContract(tusdProviders, {
        compiledContract: tusdCompiled,
        privateStateId: 'tusd',
        initialPrivateState: emptyPrivateState(),
      });
      state.tusd = d.deployTxData.public.contractAddress;
      save();
    }
    if (!state.lending) {
      report('Deploying the lending contract');
      const d = await deployContract(providers, {
        compiledContract: lendingCompiled(state.tusd),
        privateStateId: PRIVATE_STATE_ID,
        initialPrivateState: emptyPrivateState(),
      });
      state.lending = d.deployTxData.public.contractAddress;
      save();
    }
    const contracts = await handles();
    if (!state.funded) {
      report('Minting the operator float and posting the bond');
      await contracts.tusd.callTx.faucet(OPERATOR_FLOAT * TOKEN_UNITS_PER_CENT, me);
      await call(emptyPrivateState(), () => contracts.lending.callTx.postBond(BOND));
      state.funded = true;
      save();
    }
  };

  const handles = async () => {
    if (!state.tusd || !state.lending) throw new Error('not deployed');
    await tusdProviders.privateStateProvider.forContract(state.tusd).set('tusd', emptyPrivateState());
    return {
      tusd: await findDeployedContract(tusdProviders, {
        contractAddress: state.tusd,
        compiledContract: tusdCompiled,
        privateStateId: 'tusd',
      }),
      lending: await findDeployedContract(providers, {
        contractAddress: state.lending,
        compiledContract: lendingCompiled(state.tusd),
        privateStateId: PRIVATE_STATE_ID,
      }),
    };
  };

  /** One contract call with the given private state, after the wallet has synced. */
  const call = async <T>(ps: LendingPrivateState, fn: () => Promise<T>) => {
    await providers.privateStateProvider.forContract(state.lending as string).set(PRIVATE_STATE_ID, ps);
    await ctx.wallet.waitForSyncedState();
    return fn();
  };

  /** Verify a claim's signatures on-chain (submitClaim), then apply it. Returns both transactions' hashes. */
  const submitThen = async (c: LendingClaim, apply: () => Promise<{ public: { txHash: string } }>): Promise<Txs> => {
    const contracts = await handles();
    const verified = txHash(await call(c.privateState, () => contracts.lending.callTx.submitClaim()));
    return { verified, recorded: txHash(await call(c.privateState, apply)) };
  };

  const ledger = async () => {
    if (!state.lending) throw new Error('not deployed');
    const st = await providers.publicDataProvider.queryContractState(state.lending);
    if (!st) throw new Error('the lending contract is not on the indexer yet');
    return generated.ledger(ContractState.deserialize(st.contractState.serialize()).data);
  };

  /** Prove a Stripe debit, record it against its loan, and return it to the loan's lenders in tUSD. */
  const finishRepayment = async (loan: LoanRecord, r: Repayment, report: Report) => {
    const contracts = await handles();
    const id = new TextEncoder().encode(loan.text);
    if (!r.claim) {
      report('Proving the repayment (2 of 3 attestors)');
      r.claim = await attest(
        DEBIT_POLICY,
        { url: `https://api.stripe.com/v1/charges/${r.debit}`, method: 'GET', secretHeaders: authHeaders(key) },
        randomBytes(32),
      );
      save();
    }
    if (!r.recorded) {
      if (!(await ledger()).countedDebits.member(pad32(r.debit))) {
        report('Recording the repayment on-chain');
        const claim = r.claim;
        r.txs = { ...r.txs, ...(await submitThen(claim, () => contracts.lending.callTx.recordRepayment(claim.id))) };
      }
      r.recorded = true;
      save();
    }
    // A bond payout (slash) also raises the loan's remitted total; then the bond has already covered this one.
    const returned = loan.repayments.filter((x) => x.remitted).reduce((sum, x) => sum + x.cents, 0n);
    if ((await ledger()).loans.lookup(id).remitted < returned + r.cents) {
      report('Returning it to lenders in tUSD');
      const remit = await call(emptyPrivateState(), () => contracts.lending.callTx.remit(id, r.cents));
      r.txs = { ...r.txs, returned: txHash(remit) };
    }
    r.remitted = true;
    save();
  };

  const merchant = () => {
    if (!state.merchant?.linked || !state.merchant.link) throw new Error('connect the merchant first');
    return state.merchant as Required<NonNullable<OperatorState['merchant']>>;
  };

  return {
    deployment: () =>
      state.tusd && state.lending
        ? {
            networkId: NETWORK.networkId,
            lending: state.lending,
            tusd: state.tusd,
            stablecoin: stablecoinOf(state.tusd).toString('hex'),
          }
        : null,

    ensureDeployed,

    /** Onboard a Stripe test business and link its bank account on-chain. */
    connectMerchant: async (report: Report) => {
      await ensureDeployed(report);
      if (!state.merchant) {
        report('Connecting a Stripe test business');
        const account = await testBusiness(key);
        state.merchant = {
          account,
          bank: await payoutBank(key, account),
          holder: randomBytes(32),
          linked: false,
          payouts: [],
        };
        save();
      }
      const m = state.merchant;
      if (!m.linked) {
        report('Proving the business owns its bank account (2 of 3 attestors)');
        m.link ??= await attest(
          LINK_POLICY,
          {
            url: `https://api.stripe.com/v1/accounts/${m.account}/external_accounts/${m.bank}`,
            method: 'GET',
            secretHeaders: authHeaders(key),
          },
          m.holder,
        );
        save();
        report('Linking the bank account on-chain');
        const contracts = await handles();
        const link = m.link;
        m.txs = await submitThen(link, () => contracts.lending.callTx.linkBank(link.id));
        m.linked = true;
        save();
      }
    },

    /** Simulate card sales and a payout on Stripe, then prove every unrecorded payout on-chain. */
    addSales: async (cents: bigint, report: Report) => {
      const m = merchant();
      report('Creating test card sales and a payout on Stripe');
      const payout = await salesAndPayout(key, m.account, Number(cents));
      m.payouts.push({ id: payout.id, cents: BigInt(payout.cents), recorded: false });
      save();
      const contracts = await handles();
      for (const p of m.payouts.filter((x) => !x.recorded)) {
        report('Proving the payout (2 of 3 attestors)');
        const c = await attest(
          PAYOUT_POLICY,
          {
            url: `https://api.stripe.com/v1/payouts/${p.id}`,
            method: 'GET',
            secretHeaders: authHeaders({ key, account: m.account }),
          },
          m.holder,
        );
        report('Recording the payout on-chain');
        try {
          p.txs = await submitThen(c, () => contracts.lending.callTx.recordPayout(c.id));
        } catch (e) {
          // Younger than the minimum payout age: it counts once it is old enough, on a later run.
          if (!/Payout too recent/.test(String(e))) throw e;
          p.tooRecent = true;
          save();
          continue;
        }
        p.recorded = true;
        p.tooRecent = false;
        save();
      }
    },

    /** Open a loan of `cents`, repaying 10% more, open for funding for a day. */
    requestLoan: async (cents: bigint, report: Report) => {
      const m = merchant();
      const loan = newLoanId();
      const now = BigInt(Math.floor(Date.now() / 1000));
      report('Requesting the loan on-chain');
      const contracts = await handles();
      const opened = await call(m.link.privateState, () =>
        contracts.lending.callTx.requestLoan(
          m.link.id,
          loan.bytes,
          cents,
          (cents * 11n) / 10n,
          now + 86_400n,
          now + 30n * 86_400n,
        ),
      );
      state.loans.push({ text: loan.text, principal: cents, repayments: [], txs: { opened: txHash(opened) } });
      save();
    },

    /**
     * Debit the merchant's Stripe balance, prove the debit, and return it to the loan's lenders. Without an
     * amount, collects everything still owed.
     */
    collectRepayment: async (loanText: string, amount: bigint | undefined, report: Report) => {
      const m = merchant();
      const loan = state.loans.find((l) => l.text === loanText);
      if (!loan) throw new Error('unknown loan');
      const id = new TextEncoder().encode(loan.text);
      const l = await ledger();
      const collected = l.collections.member(id) ? l.collections.lookup(id).collected : 0n;
      // Debits made but not yet recorded on-chain count as collected too.
      const pending = loan.repayments.filter((x) => !x.recorded).reduce((sum, x) => sum + x.cents, 0n);
      const owed = l.loans.lookup(id).totalDue - collected - pending;
      const cents = amount ?? owed;
      if (cents <= 0n) throw new Error('nothing left to collect on this loan');
      if (cents > owed) throw new Error('more than the merchant still owes');
      report('Debiting the merchant on Stripe');
      const debit = await stripe<{ id: string }>(key, 'POST', '/v1/charges', {
        amount: Number(cents),
        currency: 'usd',
        source: m.account,
        'metadata[loan]': loan.text,
      });
      const r: Repayment = { debit: debit.id, cents, recorded: false, remitted: false };
      loan.repayments.push(r);
      save();
      await finishRepayment(loan, r, report);
    },

    /**
     * Finish repayments that a restart interrupted after Stripe debited the merchant. Each step checks the ledger
     * first, so nothing is recorded or returned twice.
     */
    resumeRepayments: async (report: Report) => {
      if (!state.lending) return;
      for (const loan of state.loans)
        for (const r of loan.repayments) if (!r.remitted) await finishRepayment(loan, r, report);
    },

    /** What the merchant and platform panels show. */
    view: async () => {
      if (!state.lending) return { deployed: false as const };
      const l = await ledger();
      const m = state.merchant;
      // The contract keys merchants on the bank account id.
      const bankKey = m?.linked ? pad32(m.bank) : undefined;
      const onChainMerchant = bankKey && l.merchants.member(bankKey) ? l.merchants.lookup(bankKey) : undefined;
      return {
        deployed: true as const,
        merchant: m
          ? {
              linked: m.linked,
              // Stripe test-mode ids; the ledger already holds them, so they are public.
              account: m.account,
              bank: m.bank,
              txs: m.txs ?? {},
              payouts: m.payouts.map((p) => ({
                id: p.id,
                cents: p.cents.toString(),
                recorded: p.recorded,
                tooRecent: p.tooRecent ?? false,
                txs: p.txs ?? {},
              })),
              unusedCents: (onChainMerchant?.unused ?? 0n).toString(),
            }
          : null,
        loans: state.loans.map((loan) => {
          const id = new TextEncoder().encode(loan.text);
          const onChain = l.loans.member(id) ? l.loans.lookup(id) : null;
          return {
            id: loan.text,
            principal: loan.principal.toString(),
            totalDue: onChain?.totalDue.toString() ?? '0',
            funded: onChain?.funded.toString() ?? '0',
            collected: (l.collections.member(id) ? l.collections.lookup(id).collected : 0n).toString(),
            remitted: onChain?.remitted.toString() ?? '0',
            active: onChain?.active ?? false,
            txs: loan.txs ?? {},
            repayments: loan.repayments.map((r) => ({
              debit: r.debit,
              cents: r.cents.toString(),
              recorded: r.recorded,
              remitted: r.remitted,
              txs: r.txs ?? {},
            })),
          };
        }),
        bond: l.bond.toString(),
      };
    },

    /** For the headless run: the contract handles and this wallet's address. */
    handles,
    address: me,
  };
};

export type Operator = Awaited<ReturnType<typeof createOperator>>;
