// Thoth is not on npm yet, so this example installs it from source.
//
//   node scripts/thoth.mjs setup   clone Thoth at the pinned commit into .thoth/,
//                                  build it, and link its packages
//   node scripts/thoth.mjs link    link an existing build (run by npm install)
//   node scripts/thoth.mjs check   fail unless installed, then relink (run before scripts)
//   node scripts/thoth.mjs witnesses   start Thoth's two local Reclaim witnesses
//
// THOTH_DIR points at your own Thoth checkout instead of .thoth/; THOTH_REPO
// clones from another remote or a mirror.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = process.env.THOTH_REPO ?? 'https://github.com/txpipe-shop/thoth.git';
/** The Thoth commit this example is built and tested against. */
const PINNED_COMMIT = 'c37afb50ee8c8992d92478e654f40ca8800cc2d6';
const PACKAGES = ['core', 'attestor', 'client', 'zk-tls'];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thoth = resolve(process.env.THOTH_DIR ?? join(root, '.thoth'));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });

const built = () => PACKAGES.every((name) => existsSync(join(thoth, 'packages', name, 'dist')));

const setup = () => {
  if (process.env.THOTH_DIR) {
    console.log(`thoth: using THOTH_DIR=${thoth}; build it yourself (npm install && npm run build)`);
  } else {
    if (!existsSync(join(thoth, '.git'))) run('git', ['clone', '--quiet', REPO, thoth], root);
    run('git', ['fetch', '--quiet', 'origin'], thoth);
    run('git', ['checkout', '--quiet', '--detach', PINNED_COMMIT], thoth);
    run('npm', ['install', '--no-audit', '--no-fund'], thoth);
    run('npm', ['run', 'build'], thoth);
  }
  link();
};

const link = () => {
  if (!built()) {
    console.log('thoth: not installed yet; run `npm run setup:thoth`');
    return;
  }
  for (const name of PACKAGES) {
    const target = join(root, 'node_modules', '@thoth', name);
    mkdirSync(dirname(target), { recursive: true });
    rmSync(target, { recursive: true, force: true });
    symlinkSync(relative(dirname(target), join(thoth, 'packages', name)), target, 'dir');
  }
  if (command !== 'check')
    console.log(`thoth: linked @thoth/{${PACKAGES.join(',')}} from ${relative(root, thoth) || thoth}`);
};

/**
 * Thoth's start-witnesses.sh on ports 8101 and 8102, logging at warn. Ctrl-C stops both.
 * The script's attestor-core clone lives in `.attestor-core/` rather than the OS temp folder,
 * which macOS clears.
 */
const witnesses = () => {
  if (!built()) {
    console.error('thoth: not installed; run `npm run setup:thoth` first');
    process.exit(1);
  }
  execFileSync('bash', ['scripts/start-witnesses.sh'], {
    cwd: join(thoth, 'packages', 'zk-tls'),
    stdio: 'inherit',
    env: {
      ...process.env,
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
      WITNESS_PORT_A: '8101',
      WITNESS_PORT_B: '8102',
      WITNESS_CLONE_DIR: process.env.WITNESS_CLONE_DIR ?? join(root, '.attestor-core'),
    },
  });
};

const command = process.argv[2] ?? 'link';
if (command === 'setup') setup();
else if (command === 'witnesses') witnesses();
else if (command === 'link') link();
else if (command === 'check') {
  // npm prunes these links whenever a package is added, so scripts relink before running.
  if (!built()) {
    console.error('thoth: not installed; run `npm run setup:thoth` first');
    process.exit(1);
  }
  link();
} else {
  console.error(`unknown command ${command}; use setup, link, check or witnesses`);
  process.exit(1);
}
