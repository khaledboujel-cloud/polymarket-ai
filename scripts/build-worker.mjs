/**
 * Build the Cloudflare Workers bundle (Sites deployment).
 *
 *   npm run build:worker   → dist/worker.js
 *
 * Node-only modules are replaced by stubs: the Worker stores state in D1 and
 * performs HTTP through the runtime fetch (see src/http.js).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const shim = (name) => path.join(root, 'src/worker/shims', name);

const stubs = {
  'node:fs': shim('fs.js'),
  fs: shim('fs.js'),
  'node:http': shim('empty.js'),
  http: shim('empty.js'),
  'node:https': shim('empty.js'),
  https: shim('empty.js'),
  'node:os': shim('empty.js'),
  os: shim('empty.js'),
  'node:child_process': shim('empty.js'),
  child_process: shim('empty.js'),
  'node:util': shim('empty.js'),
  util: shim('empty.js'),
};

const stubPlugin = {
  name: 'workers-stubs',
  setup(b) {
    b.onResolve({ filter: /^(node:)?(fs|http|https|os|child_process|util)$/ }, (args) => {
      const target = stubs[args.path];
      return target ? { path: target } : null;
    });
  },
};

await build({
  entryPoints: [path.join(root, 'src/worker.js')],
  outfile: path.join(root, 'dist/worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  external: ['node:crypto', 'node:path', 'node:url'],
  plugins: [stubPlugin],
  logLevel: 'info',
});
