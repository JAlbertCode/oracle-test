// Everything the lender page does on Midnight: connect a wallet through the
// DApp connector, read loans from the indexer, and call the lending and
// stablecoin contracts. The wallet proves, balances and submits each transaction.
import { ContractState } from '@midnight-ntwrk/compact-runtime';
import { findDeployedContract } from '@midnight-ntwrk/midnight-js-contracts';
import {
  dappConnectorProofProvider,
  dappConnectorWalletProviders,
} from '@midnight-ntwrk/midnight-js-dapp-connector-proof-provider';
import { FetchZkConfigProvider } from '@midnight-ntwrk/midnight-js-fetch-zk-config-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { CostModel } from '@midnight-ntwrk/midnight-js-protocol/v9';
import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/v9/compact-js';
import type { MidnightProviders } from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import type { ConnectedAPI, InitialAPI } from '@midnightntwrk/dapp-connector-api';
import { MidnightBech32m, UnshieldedAddress } from '@midnightntwrk/wallet-sdk-address-format';
import * as Lending from '../../contract/src/managed/p2p_lending/contract/index.js';
import * as Tusd from '../../contract/src/managed/tusd/contract/index.js';
import {
  emptyPrivateState,
  type LendingPrivateState,
  lendingWitnesses,
  TOKEN_UNITS_PER_CENT,
} from '../../contract/src/witnesses.js';
import { messageOf } from './errors.js';

/** The contracts this page talks to, as reported by the platform backend. */
export type Deployment = { networkId: string; lending: string; tusd: string; stablecoin: string };

export type LoanView = {
  id: string;
  backedBy: bigint;
  principal: bigint;
  totalDue: bigint;
  funded: bigint;
  remitted: bigint;
  fundBy: Date;
  dueBy: Date;
  active: boolean;
  /** This lender's stake and what it can claim now. */
  position: bigint;
  /** What this lender has already taken out of the loan's repayments. */
  claimed: bigint;
  claimable: bigint;
};

type LendingCircuit = keyof Lending.ProvableCircuits<LendingPrivateState>;
type TusdCircuit = keyof Tusd.ProvableCircuits<LendingPrivateState>;

const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0+$/, '');
const bytes = (s: string) => new TextEncoder().encode(s);
/** The hash of the transaction a finished contract call landed in. */
const txHash = (r: { public: { txHash: string } }) => r.public.txHash;

/** Wallets that registered with the DApp connector in this browser. */
export const availableWallets = (): InitialAPI[] =>
  Object.values((globalThis as { midnight?: Record<string, InitialAPI> }).midnight ?? {});

/**
 * Ask the wallet to connect. Some wallets fail the first request after a page load with an internal
 * error and succeed a moment later, so internal errors are retried. A refusal or wrong network is not.
 */
const connectWallet = async (wallet: InitialAPI, networkId: string): Promise<ConnectedAPI> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await wallet.connect(networkId);
    } catch (e) {
      if (/network/i.test(messageOf(e)))
        throw new Error(`${wallet.name} is on a different network. Switch it to ${networkId} and connect again.`);
      const internal = (e as { code?: unknown }).code === 'InternalError';
      if (!internal || attempt === 4) throw e;
      await new Promise((resolve) => setTimeout(resolve, 750 * attempt));
    }
  }
};

/** A lender's connected session: the wallet, its address and the two contracts. */
export const connect = async (wallet: InitialAPI, deployment: Deployment) => {
  const api = await connectWallet(wallet, deployment.networkId);
  // The page needs only the wallet's network and indexer. Midnight.js's dappConnectorNetwork also requires a
  // node URI, which some wallets leave empty; transactions go through the wallet, so none is needed here.
  const config = await api.getConfiguration();
  if (config.networkId !== deployment.networkId)
    throw new Error(
      `${wallet.name} is on ${config.networkId}. Switch it to ${deployment.networkId} and connect again.`,
    );
  const network = {
    networkId: config.networkId,
    indexer: { queryURL: config.indexerUri, subscriptionURL: config.indexerWsUri },
  };
  const { walletProvider, midnightProvider } = await dappConnectorWalletProviders(api);
  const { unshieldedAddress } = await api.getUnshieldedAddress();
  const me = new Uint8Array(MidnightBech32m.parse(unshieldedAddress).decode(UnshieldedAddress, network.networkId).data);

  const providersFor = async <C extends string>(
    contract: string,
  ): Promise<MidnightProviders<C, string, LendingPrivateState>> => {
    const zkConfigProvider = new FetchZkConfigProvider<C>(new URL(`zk/${contract}`, window.location.href).href, {
      // The provider calls fetchFunc as a method, which the browser's fetch rejects ("Illegal invocation")
      // unless it is wrapped.
      fetchFunc: ((input, init) => globalThis.fetch(input, init)) as typeof fetch,
    });
    return createMidnightProviders({
      privateStateProvider: levelPrivateStateProvider<string, LendingPrivateState>({
        privateStateStoreName: `${contract}-lender`,
        signingKeyStoreName: `${contract}-lender-keys`,
        // Lenders keep no secrets here: funding and claiming open no claim.
        privateStoragePasswordProvider: () => `lender-${unshieldedAddress}`,
        accountId: unshieldedAddress,
      }),
      publicDataProvider: indexerPublicDataProvider(network.indexer.queryURL, network.indexer.subscriptionURL),
      zkConfigProvider,
      proofProvider: await dappConnectorProofProvider(api, zkConfigProvider, CostModel.initialCostModel()),
      walletProvider,
      midnightProvider,
      config: { networkId: network.networkId, ttlSeconds: 3600 },
    });
  };

  const lendingProviders = await providersFor<LendingCircuit>('p2p_lending');
  const lending = await findDeployedContract(lendingProviders, {
    contractAddress: deployment.lending,
    compiledContract: CompiledContract.make<Lending.Contract<LendingPrivateState>>(
      'p2p_lending',
      Lending.Contract,
    ).pipe(
      CompiledContract.withWitnesses(lendingWitnesses()),
      CompiledContract.withCompiledFileAssets('zk/p2p_lending'),
    ),
    privateStateId: 'lender',
    initialPrivateState: emptyPrivateState(),
  });
  const tusdProviders = await providersFor<TusdCircuit>('tusd');
  const tusd = await findDeployedContract(tusdProviders, {
    contractAddress: deployment.tusd,
    compiledContract: CompiledContract.make<Tusd.Contract<LendingPrivateState>>('tusd', Tusd.Contract).pipe(
      CompiledContract.withVacantWitnesses,
      CompiledContract.withCompiledFileAssets('zk/tusd'),
    ),
    privateStateId: 'lender',
    initialPrivateState: emptyPrivateState(),
  });

  const readLedger = async () => {
    const state = await lendingProviders.publicDataProvider.queryContractState(deployment.lending);
    if (!state) throw new Error('the lending contract is not on this network');
    return Lending.ledger(ContractState.deserialize(state.contractState.serialize()).data);
  };

  return {
    address: unshieldedAddress,

    /** The wallet's stablecoin balance, in cents. */
    balance: async (): Promise<bigint> =>
      ((await api.getUnshieldedBalances())[deployment.stablecoin] ?? 0n) / TOKEN_UNITS_PER_CENT,

    loans: async (): Promise<LoanView[]> => {
      const l = await readLedger();
      return [...l.loans].map(([id, loan]) => {
        const key = Lending.pureCircuits.positionKey(id, me);
        const pos = l.positions.member(key) ? l.positions.lookup(key) : { amount: 0n, claimed: 0n };
        const entitled = loan.principal === 0n ? 0n : (loan.remitted * pos.amount) / loan.principal;
        return {
          id: text(id),
          backedBy: loan.backedBy,
          principal: loan.principal,
          totalDue: loan.totalDue,
          funded: loan.funded,
          remitted: loan.remitted,
          fundBy: new Date(Number(loan.fundBy) * 1000),
          dueBy: new Date(Number(loan.dueBy) * 1000),
          active: loan.active,
          position: pos.amount,
          claimed: pos.claimed,
          claimable: entitled > pos.claimed ? entitled - pos.claimed : 0n,
        };
      });
    },

    /** Test only: mint stablecoin to this wallet. */
    mint: async (cents: bigint) => txHash(await tusd.callTx.faucet(cents * TOKEN_UNITS_PER_CENT, me)),

    fund: async (loanId: string, cents: bigint) => txHash(await lending.callTx.fund(bytes(loanId), cents, me)),

    /** Take back this lender's stake in a loan that closed without filling. */
    refund: async (loanId: string) => txHash(await lending.callTx.refund(bytes(loanId), me)),

    claim: async (loanId: string) => {
      const l = await readLedger();
      const id = bytes(loanId);
      const loan = l.loans.lookup(id);
      const pos = l.positions.lookup(Lending.pureCircuits.positionKey(id, me));
      return txHash(await lending.callTx.claim(id, me, (loan.remitted * pos.amount) / loan.principal));
    },
  };
};

export type Session = Awaited<ReturnType<typeof connect>>;
