// One command for the live demo: `npm run dev`.
// Starts the two Reclaim witnesses from the sibling Thoth checkout, waits for
// them, then runs the demo.
// Ctrl-C stops everything.
//
// Settings (environment or .env): WITNESS_PORT_A / WITNESS_PORT_B (default
// 8101 / 8102), PORT (3000), THOTH_DIR (../thoth).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

try {
  process.loadEnvFile(new URL('../.env', import.meta.url));
} catch {
  // No .env: settings come from the shell.
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thoth = resolve(process.env.THOTH_DIR ?? join(root, '..', 'thoth'));
const witnessScript = join(thoth, 'packages', 'zk-tls', 'scripts', 'start-witnesses.sh');
const portA = process.env.WITNESS_PORT_A ?? '8101';
const portB = process.env.WITNESS_PORT_B ?? '8102';
const port = process.env.PORT ?? '3000';
// Reclaim's witnesses log each claim's extracted values at info level
// (attestor-core src/server/utils/assert-valid-claim-request.ts), which would
// write balances to their log files. Keep logs at warn unless asked otherwise.
const logLevel = process.env.LOG_LEVEL ?? 'warn';

const log = (msg) => console.log(`[dev] ${msg}`);
const fail = (msg) => {
  console.error(`[dev] ${msg}`);
  process.exit(1);
};

const answers = async (p) => {
  try {
    return (await fetch(`http://localhost:${p}/address`, { signal: AbortSignal.timeout(1000) })).ok;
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
      process.kill(-child.pid, 'SIGTERM'); // whole process group
    } catch {
      // already gone
    }
  }
  setTimeout(() => process.exit(code), 500);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

const run = (name, cmd, args, opts = {}) => {
  const child = spawn(cmd, args, { ...opts, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return child;
};

if (!existsSync(witnessScript)) fail(`no witness script at ${witnessScript}; set THOTH_DIR`);
for (const p of [portA, portB]) {
  if (await answers(p)) fail(`something already answers on port ${p}; set WITNESS_PORT_A/B to free ports`);
}

log(`starting witnesses on ${portA} and ${portB}`);
run('witnesses', 'bash', [witnessScript], {
  cwd: join(thoth, 'packages', 'zk-tls'),
  env: { ...process.env, LOG_LEVEL: logLevel, WITNESS_PORT_A: portA, WITNESS_PORT_B: portB },
});

const deadline = Date.now() + 180_000;
while (!((await answers(portA)) && (await answers(portB)))) {
  if (stopping) process.exit(1);
  if (Date.now() > deadline) {
    fail('witnesses did not come up within 3 minutes');
  }
  await new Promise((r) => setTimeout(r, 1000));
}
log('witnesses ready');

run('demo', 'npm', ['run', 'demo'], {
  cwd: root,
  env: {
    ...process.env,
    LOG_LEVEL: logLevel,
    PORT: port,
    WITNESS_URLS: `ws://localhost:${portA}/ws,ws://localhost:${portB}/ws`,
  },
});
