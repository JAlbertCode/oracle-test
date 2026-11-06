// Thoth is not on npm, and npm fails to install its workspace packages as
// file: dependencies. Link them from a sibling checkout instead. The checkout
// must be built first: `cd ../thoth && npm install && npm run build`.
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thoth = resolve(process.env.THOTH_DIR ?? join(root, '..', 'thoth'));
const packages = ['core', 'attestor', 'client', 'zk-tls'];

for (const name of packages) {
  const source = join(thoth, 'packages', name);
  if (!existsSync(join(source, 'dist'))) {
    console.error(
      `link-thoth: ${source}/dist is missing. Build Thoth first (npm install && npm run build in ${thoth}).`,
    );
    process.exit(1);
  }
  const target = join(root, 'node_modules', '@thoth', name);
  mkdirSync(dirname(target), { recursive: true });
  rmSync(target, { recursive: true, force: true });
  // Relative, so the link works wherever both checkouts sit (another machine, a VM mount).
  symlinkSync(relative(dirname(target), source), target, 'dir');
}
console.log(`link-thoth: linked @thoth/{${packages.join(',')}} from ${thoth}`);
