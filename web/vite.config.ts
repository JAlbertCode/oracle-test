// The lending page. It talks to the operator API (network/server.ts) under /api
// and loads circuit keys from the full ZK builds (`npm run compact:network`).
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import wasm from 'vite-plugin-wasm';

const root = path.resolve(import.meta.dirname, '..');

/** Serve each contract's keys and ZKIR at /zk/<contract>/, from network/.build/<contract>/. */
const circuitKeys = (): Plugin => ({
  name: 'circuit-keys',
  configureServer(server) {
    server.middlewares.use('/zk', (req, res, next) => {
      const relative = decodeURIComponent((req.url ?? '').split('?')[0] ?? '').replace(/^\/+/, '');
      const file = path.resolve(root, 'network', '.build', relative);
      if (
        !file.startsWith(path.join(root, 'network', '.build') + path.sep) ||
        !existsSync(file) ||
        !statSync(file).isFile()
      ) {
        next();
        return;
      }
      res.setHeader('Content-Type', 'application/octet-stream');
      createReadStream(file).pipe(res);
    });
  },
});

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), wasm(), circuitKeys()],
  build: { target: 'esnext' },
  server: {
    port: 5173,
    fs: { allow: [root] },
    proxy: { '/api': `http://127.0.0.1:${process.env.API_PORT ?? 3001}` },
  },
});
