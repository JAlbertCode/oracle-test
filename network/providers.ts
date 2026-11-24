// Midnight.js providers for running the contracts on a Midnight network: the
// wallet as Midnight.js's wallet and midnight providers, plus the indexer, the
// proof server, the ZK artifacts and a local private-state store.
// Transactions cross between Midnight.js and the wallet as bytes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { type FinalizedTransaction, ZswapSecretKeys } from '@midnight-ntwrk/midnight-js-protocol/v9';
import {
  createLedger9MidnightProvider,
  createLedger9WalletProvider,
  type MidnightProvider,
  type MidnightProviders,
  type WalletProvider,
} from '@midnight-ntwrk/midnight-js-types';
import { createMidnightProviders } from '@midnight-ntwrk/midnight-js-utils';
import { type FinalizedTx, ProtocolVersion, WalletTransaction } from '@midnightntwrk/wallet-sdk';
import { Cause, Either, Runtime } from 'effect';
import * as Rx from 'rxjs';
import { log, NETWORK, type WalletContext } from './wallet.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Full-ZK builds of the contracts (`npm run compact:network`). */
export const BUILD_DIR = path.join(here, '.build');
/** Deployment records, keys and private state, per network. Git-ignored. */
export const STATE_DIR = path.join(here, '.state', NETWORK.networkId);

/** An error and its causes, one per line, without transaction bytes. */
export const describeError = (error: unknown): string => {
  let current: unknown = Runtime.isFiberFailure(error) ? Cause.squash(error[Runtime.FiberFailureCauseId]) : error;
  const lines: string[] = [];
  for (let depth = 0; current && depth < 10; depth++) {
    const e = current as Record<string, unknown>;
    const fields = Object.fromEntries(
      Object.entries(e).filter(([k]) => !['txData', 'cause', 'stack', 'message', '_tag', 'name'].includes(k)),
    );
    const extra = Object.keys(fields).length ? ` ${inspect(fields, { depth: 3, breakLength: Infinity })}` : '';
    lines.push(
      `${'  '.repeat(depth)}${String(e._tag ?? e.name ?? typeof current)}: ${String(e.message ?? '')}${extra}`,
    );
    current = e.cause;
  }
  return lines.join('\n');
};

/** The wallet as Midnight.js's wallet and midnight providers. */
const walletProviders = ({
  wallet,
  seeds,
  unshieldedKeystore,
  forks,
}: WalletContext): WalletProvider & MidnightProvider => {
  const zswapKeys = ZswapSecretKeys.fromSeed(seeds.shielded);
  const unwrap = async (handle: FinalizedTx): Promise<FinalizedTransaction> => {
    const active = (await Rx.firstValueFrom(wallet.state())).activeProtocolVersion;
    const epoch = ProtocolVersion.epochOf(active, forks.v9);
    return Either.getOrThrow(WalletTransaction.unwrapWithin<FinalizedTransaction>(handle, epoch));
  };
  const walletProvider = createLedger9WalletProvider({
    getCoinPublicKey: () => zswapKeys.coinPublicKey,
    getEncryptionPublicKey: () => zswapKeys.encryptionPublicKey,
    balanceTx: async (tx, ttl) => {
      const handle = wallet.adoptTransaction(tx.serialize(), 'Unbound');
      const recipe = await wallet.balanceUnboundTransaction(handle, {
        ttl: ttl ?? new Date(Date.now() + 30 * 60 * 1000),
      });
      const signed = await wallet.signRecipe(recipe, unshieldedKeystore.signDataAsync);
      return unwrap(await wallet.finalizeRecipe(signed));
    },
  });
  const midnightProvider = createLedger9MidnightProvider(async (tx) => {
    try {
      return await wallet.submitTransaction(wallet.adoptTransaction(tx.serialize(), 'Finalized'));
    } catch (error) {
      // Midnight.js redacts the provider's cause, so log the chain here, minus transaction bytes.
      log(`submit failed: ${describeError(error)}`);
      throw error;
    }
  });
  return {
    supportedEras: walletProvider.supportedEras,
    balanceTx: (tx, ttl) => walletProvider.balanceTx(tx, ttl),
    getCoinPublicKey: () => walletProvider.getCoinPublicKey(),
    getEncryptionPublicKey: () => walletProvider.getEncryptionPublicKey(),
    submitTx: (tx) => midnightProvider.submitTx(tx),
  };
};

/** Providers for one compiled contract in BUILD_DIR. */
export const makeProviders = <C extends string, Id extends string, PS>(
  ctx: WalletContext,
  opts: { contract: string; privateStateId: Id },
): MidnightProviders<C, Id, PS> => {
  const wallet = walletProviders(ctx);
  const zkConfigProvider = new NodeZkConfigProvider<C>(path.join(BUILD_DIR, opts.contract));
  return createMidnightProviders({
    privateStateProvider: levelPrivateStateProvider<Id, PS>({
      midnightDbName: path.join(STATE_DIR, 'level-db'),
      privateStateStoreName: `${opts.contract}-private-state`,
      signingKeyStoreName: `${opts.contract}-signing-keys`,
      // A local store for a test wallet. Use a real secret for anything holding value.
      privateStoragePasswordProvider: () => process.env.PRIVATE_STATE_PASSWORD ?? 'local-test-store-Passw0rd!',
      accountId: Buffer.from(wallet.getCoinPublicKey()).toString('hex'),
    }),
    publicDataProvider: indexerPublicDataProvider(NETWORK.indexer, NETWORK.indexerWS),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(NETWORK.proofServer, zkConfigProvider),
    walletProvider: wallet,
    midnightProvider: wallet,
    config: { networkId: NETWORK.networkId, ttlSeconds: 3600 },
  });
};
