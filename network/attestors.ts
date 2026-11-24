// The attestors these scripts run in-process, each trusting one local Reclaim
// witness. In production each attestor is a separate operator reached over
// HTTP (see @thoth/client for the transport).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sampleJubjubSchnorrSk } from '@midnight-ntwrk/compact-runtime';
import { zkFetchProver } from '@thoth/zk-tls/prover';
import { makeAttestor, type Operator } from '../contract/src/attest.js';
import { REGISTRY_SIZE } from '../contract/src/lending.js';
import { STATE_DIR } from './providers.js';
import { log } from './wallet.js';

const ATTESTORS_FILE = path.join(STATE_DIR, 'attestors.json');

/**
 * The attestors' secret scalars, created once per network and reused, since a
 * deployed contract pins their public keys. Test keys only, kept in the
 * git-ignored state folder.
 */
export const attestorSecrets = (): bigint[] => {
  mkdirSync(STATE_DIR, { recursive: true });
  if (!existsSync(ATTESTORS_FILE)) {
    const sks = Array.from({ length: REGISTRY_SIZE }, () => sampleJubjubSchnorrSk().toString());
    writeFileSync(ATTESTORS_FILE, `${JSON.stringify({ sks }, null, 2)}\n`, { mode: 0o600 });
    log(`created ${REGISTRY_SIZE} attestor keys in ${path.relative(process.cwd(), ATTESTORS_FILE)}`);
  }
  return (JSON.parse(readFileSync(ATTESTORS_FILE, 'utf8')).sks as string[]).map(BigInt);
};

/** Witness URLs, from WITNESS_URLS (comma-separated) or Thoth's two local witnesses. */
const WITNESS_URLS = (process.env.WITNESS_URLS ?? 'ws://localhost:8101/ws,ws://localhost:8102/ws')
  .split(',')
  .map((u) => u.trim())
  .filter(Boolean);

const witnessAddress = async (wsUrl: string): Promise<string> => {
  const url = new URL(wsUrl);
  url.protocol = 'http:';
  url.pathname = '/address';
  const res = await fetch(url).catch(() => null);
  if (!res?.ok) throw new Error(`witness at ${wsUrl} is not reachable`);
  return ((await res.json()) as { address: string }).address;
};

/** One operator per witness, signing with the deployed attestor keys in registry order. */
export const operators = (sks: bigint[]): Promise<Operator[]> =>
  Promise.all(
    WITNESS_URLS.map(async (witnessUrl, i) => ({
      attestor: makeAttestor(`attestor-${i}`, await witnessAddress(witnessUrl), sks[i]),
      prover: zkFetchProver({ witnessUrl }),
    })),
  );
