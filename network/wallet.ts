// The wallet that pays for deploying and calling the contracts: sync, show
// balances, and register NIGHT for DUST generation. Built on the Midnight
// Wallet SDK. The seed comes from WALLET_SEED (32-byte hex master seed) and is
// never printed.
//
//   WALLET_SEED=... npm run wallet -- status
//   WALLET_SEED=... npm run wallet -- register

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import {
  createKeystore,
  DustWallet,
  type FacadeState,
  InMemoryTransactionHistoryStorage,
  mergeWalletEntries,
  type ProtocolVersion,
  ShieldedWallet,
  Token,
  type UnshieldedKeystore,
  PublicKey as UnshieldedPublicKey,
  UnshieldedWallet,
  WalletEntrySchema,
  WalletFacade,
  WalletSeeds,
} from '@midnightntwrk/wallet-sdk';
import * as Rx from 'rxjs';

// Settings may come from .env (git-ignored) as well as the shell.
try {
  process.loadEnvFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env'));
} catch {
  // no .env: settings come from the shell
}

const proofServer = process.env.PROOF_SERVER_URL ?? 'http://127.0.0.1:6300';

/**
 * Preprod's node and indexer are Blockfrost's and need a project id
 * (BLOCKFROST_PROJECT_ID, starts with `nightpreprod`). Never log these URLs.
 */
const preprod = () => {
  const id = process.env.BLOCKFROST_PROJECT_ID?.trim();
  if (!id) throw new Error('Preprod needs BLOCKFROST_PROJECT_ID (a Blockfrost Midnight Preprod project id)');
  const q = `?project_id=${encodeURIComponent(id)}`;
  return {
    networkId: 'preprod',
    node: `https://rpc.midnight-preprod.blockfrost.io${q}`,
    nodeWS: `wss://rpc.midnight-preprod.blockfrost.io${q}`,
    indexer: `https://midnight-preprod.blockfrost.io/api/v0${q}`,
    indexerWS: `wss://midnight-preprod.blockfrost.io/api/v0/ws${q}`,
    proofServer,
  };
};

const preview = () => ({
  networkId: 'preview',
  node: 'https://rpc.preview.midnight.network',
  nodeWS: 'wss://rpc.preview.midnight.network',
  indexer: 'https://indexer.preview.midnight.network/api/v4/graphql',
  indexerWS: 'wss://indexer.preview.midnight.network/api/v4/graphql/ws',
  proofServer,
});

/** The network to use, from MIDNIGHT_NETWORK (`preview`, the default, or `preprod`). */
export const NETWORK = (() => {
  const name = process.env.MIDNIGHT_NETWORK ?? 'preview';
  if (name === 'preview') return preview();
  if (name === 'preprod') return preprod();
  throw new Error(`MIDNIGHT_NETWORK must be preview or preprod, not ${name}`);
})();

export interface WalletContext {
  readonly wallet: WalletFacade;
  readonly seeds: WalletSeeds;
  readonly unshieldedKeystore: UnshieldedKeystore;
  /** Where each ledger version begins on the network. */
  readonly forks: ProtocolVersion.ForkSchedule;
}

// Progress goes to stderr so stdout carries only results.
export const log = (message: string): void => {
  process.stderr.write(`  · ${message}\n`);
};

export const readSeed = (): string => {
  const seed = process.env.WALLET_SEED?.trim();
  if (!seed || !/^[0-9a-fA-F]{64}$/.test(seed)) {
    throw new Error('WALLET_SEED must be a 32-byte hex master seed');
  }
  return seed;
};

/** Build, start and sync the wallet on the selected network. */
export const startWallet = async (seed: string): Promise<WalletContext> => {
  // The SDK's default fork schedule covers both networks: Preview began on Ledger 9,
  // and Preprod's older Ledger 8 history syncs under the same preset.
  const configuration = WalletFacade.resolveConfiguration({
    networkId: NETWORK.networkId,
    costParameters: { feeBlocksMargin: 5 },
    relayURL: new URL(NETWORK.nodeWS),
    provers: { v9: { kind: 'server', url: new URL(NETWORK.proofServer) } },
    indexerClientConnection: {
      indexerHttpUrl: NETWORK.indexer,
      indexerWsUrl: NETWORK.indexerWS,
    },
    txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
  });
  const seeds = WalletSeeds.fromMasterSeed(Buffer.from(seed, 'hex'));
  const unshieldedKeystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, configuration.networkId);
  // A long first sync (Preprod) resumes from the last snapshot instead of genesis.
  const saved = existsSync(SNAPSHOT_FILE) ? (JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8')) as Snapshot) : undefined;
  type Serializable = { serializeState(): Promise<string> };
  const parts: Partial<Record<keyof Snapshot, Serializable | Promise<Serializable>>> = {};
  const wallet = await WalletFacade.init({
    configuration,
    shielded: (config) =>
      (parts.shielded = saved
        ? ShieldedWallet(config).restore(saved.shielded)
        : ShieldedWallet(config).startWithSeed(seeds.shielded)),
    unshielded: (config) =>
      (parts.unshielded = saved
        ? UnshieldedWallet(config).restore(saved.unshielded)
        : UnshieldedWallet(config).startWithPublicKey(UnshieldedPublicKey.fromKeyStore(unshieldedKeystore))),
    dust: (config) =>
      (parts.dust = saved ? DustWallet(config).restore(saved.dust) : DustWallet(config).startWithSeed(seeds.dust)),
  });
  const snapshot = async (): Promise<void> => {
    if (!parts.shielded || !parts.unshielded || !parts.dust) return;
    const [shielded, unshielded, dust] = await Promise.all([parts.shielded, parts.unshielded, parts.dust]);
    const state: Snapshot = {
      shielded: await shielded.serializeState(),
      unshielded: await unshielded.serializeState(),
      dust: await dust.serializeState(),
    };
    mkdirSync(path.dirname(SNAPSHOT_FILE), { recursive: true });
    writeFileSync(`${SNAPSHOT_FILE}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${SNAPSHOT_FILE}.tmp`, SNAPSHOT_FILE);
  };
  await wallet.start(seeds);
  log(`syncing wallet with ${NETWORK.networkId}${saved ? ' from the saved snapshot' : ''}`);
  const started = Date.now();
  const every = setInterval(() => {
    snapshot().then(
      () => log(`snapshot saved at ${((Date.now() - started) / 60000).toFixed(0)} min`),
      (e: unknown) => log(`snapshot failed: ${String(e)}`),
    );
  }, 5 * 60_000);
  try {
    await wallet.waitForSyncedState();
  } finally {
    clearInterval(every);
  }
  await snapshot().catch((e: unknown) => log(`snapshot failed: ${String(e)}`));
  log(`synced in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return { wallet, seeds, unshieldedKeystore, forks: configuration.forks };
};

interface Snapshot {
  shielded: string;
  unshielded: string;
  dust: string;
}

/** Serialized wallet state per network. Git-ignored; holds wallet data, test wallet only. */
const SNAPSHOT_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '.state',
  NETWORK.networkId,
  'wallet-snapshot.json',
);

const waitFor = (wallet: WalletFacade, ready: (s: FacadeState) => boolean): Promise<FacadeState> =>
  Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(2_000, undefined, { leading: true, trailing: true }),
      Rx.filter((s) => s.isSynced && ready(s)),
    ),
  );

const dustOf = (s: FacadeState): bigint => s.dust.balance(new Date());

/** Addresses and balances. Safe to print: this is a public test wallet. */
const summary = (s: FacadeState, keystore: UnshieldedKeystore) => {
  const coins = s.unshielded.availableCoins;
  return {
    unshieldedAddress: keystore.getBech32Address().asString(),
    night: (s.unshielded.balances[Token.night] ?? 0n).toString(),
    nightUtxos: coins.length,
    nightUtxosRegisteredForDust: coins.filter((c) => c.meta.registeredForDustGeneration).length,
    dust: dustOf(s).toString(),
  };
};

/**
 * Register every unregistered NIGHT UTXO for DUST generation and wait for DUST.
 * A first registration pays its own fee from DUST its NIGHT has already
 * generated, so it waits for that first.
 */
const registerForDust = async ({ wallet, unshieldedKeystore }: WalletContext): Promise<void> => {
  const state = await wallet.waitForSyncedState();
  const unregistered = state.unshielded.availableCoins.filter((c) => !c.meta.registeredForDustGeneration);
  if (unregistered.length === 0) {
    log(dustOf(state) > 0n ? 'already registered and holding DUST' : 'no unregistered NIGHT UTXOs');
  } else {
    const { fee } = await wallet.estimateRegistration(unregistered);
    log(`registering ${unregistered.length} NIGHT UTXO(s); fee ${fee}, waiting for enough generated DUST`);
    await wallet.waitForGeneratedDust(unregistered, fee);
    const recipe = await wallet.registerNightUtxosForDustGeneration(
      unregistered,
      unshieldedKeystore.getPublicKey(),
      unshieldedKeystore.signDataAsync,
    );
    const txId = await wallet.submitTransaction(await wallet.finalizeRecipe(recipe));
    log(`registration submitted: ${String(txId)}`);
  }
  log('waiting for DUST');
  await waitFor(wallet, (s) => dustOf(s) > 0n);
};

const main = async (): Promise<void> => {
  const command = process.argv[2] ?? 'status';
  if (command !== 'status' && command !== 'register') {
    throw new Error(`unknown command ${command}; use status or register`);
  }
  const ctx = await startWallet(readSeed());
  try {
    if (command === 'register') await registerForDust(ctx);
    const state = await ctx.wallet.waitForSyncedState();
    console.log(JSON.stringify(summary(state, ctx.unshieldedKeystore), null, 2));
  } finally {
    await ctx.wallet.stop();
  }
};

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(inspect(error, { depth: 8 }));
      process.exit(1);
    },
  );
}
