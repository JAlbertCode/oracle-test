// `npm run dev`: everything the lending page needs, in one command.
//   1. Checks Thoth is installed and the contracts are built (builds them if not).
//   2. Starts Thoth's two local Reclaim witnesses and waits for them.
//   3. Starts the platform service (network/server.ts) and the page (Vite).
// Ctrl-C stops everything. The proof server runs separately (see README).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WITNESS_PORTS = [8101, 8102];

const log = (message) => console.log(`[dev] ${message}`);
const fail = (message) => {
  console.error(`[dev] ${message}`);
  process.exit(1);
};

const answers = async (url) => {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
};

const children = [];
let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try {
      process.kill(-child.pid, 'SIGTERM'); // the whole process group
    } catch {
      // already gone
    }
  }
  setTimeout(() => process.exit(code), 500);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

const start = (name, cmd, args) => {
  const child = spawn(cmd, args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  const prefix = (stream, out) =>
    stream.on('data', (buf) => {
      for (const line of buf.toString().split('\n')) if (line.trim()) out.write(`[${name}] ${line}\n`);
    });
  prefix(child.stdout, process.stdout);
  prefix(child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!stopping) {
      console.error(`[dev] ${name} exited (${code}); stopping`);
      stop(code ?? 1);
    }
  });
  children.push(child);
};

const waitFor = async (what, check, seconds) => {
  const deadline = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (stopping) process.exit(1);
    if (Date.now() > deadline) fail(`${what} did not come up within ${seconds} s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
};

execFileSync('node', ['scripts/thoth.mjs', 'check'], { cwd: root, stdio: 'inherit' });
if (!process.env.WALLET_SEED) fail('set WALLET_SEED to the operator wallet seed (see README)');
// Build the contracts' keys on the first run, and again whenever a contract source is newer than its build.
const built = join(root, 'network', '.build', 'p2p_lending', 'compiler', 'contract-info.json');
const sources = readdirSync(join(root, 'contract', 'src'), { recursive: true })
  .filter((f) => String(f).endsWith('.compact'))
  .map((f) => statSync(join(root, 'contract', 'src', String(f))).mtimeMs);
if (!existsSync(built) || Math.max(...sources) > statSync(built).mtimeMs) {
  const first = !existsSync(built);
  log(`building the contracts with their keys (${first ? 'first run' : 'a contract changed'}, a few minutes)`);
  execFileSync('npm', ['run', '-s', 'compact:network'], { cwd: root, stdio: 'inherit' });
  if (!first)
    log(
      'contracts already deployed keep their old code: delete network/.state/<network>/operator.json to deploy fresh',
    );
}
const proofServer = process.env.PROOF_SERVER_URL ?? 'http://127.0.0.1:6300';
if (!(await answers(`${proofServer}/version`))) fail(`no proof server at ${proofServer}; start it first (see README)`);
for (const port of WITNESS_PORTS) {
  if (await answers(`http://localhost:${port}/address`)) fail(`something already answers on port ${port}`);
}

log('starting the witnesses');
start('witnesses', 'node', ['scripts/thoth.mjs', 'witnesses']);
await waitFor(
  'the witnesses',
  async () => (await Promise.all(WITNESS_PORTS.map((p) => answers(`http://localhost:${p}/address`)))).every(Boolean),
  300,
);

log('starting the platform service and the page');
start('platform', 'npx', ['tsx', 'network/server.ts']);
start('web', 'npx', ['vite', '--config', 'web/vite.config.ts']);
log('open http://localhost:5173');
