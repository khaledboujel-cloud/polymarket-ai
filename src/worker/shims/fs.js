// Stub used only when bundling for Cloudflare Workers (Sites hosting).
// The Worker reads and writes state through D1 (see store.js), never the
// filesystem; this keeps the shared modules importable.
function unavailable() {
  throw new Error('node:fs is not available in the Workers runtime');
}

export const existsSync = () => false;
export const mkdirSync = () => {};
export const readFileSync = unavailable;
export const writeFileSync = unavailable;
export const renameSync = unavailable;
export const rmSync = unavailable;
export const statSync = unavailable;
export const openSync = unavailable;
export const closeSync = () => {};
export const fsyncSync = () => {};
export const appendFileSync = unavailable;
export const readdirSync = () => [];
export const promises = { readFile: unavailable, writeFile: unavailable, mkdir: unavailable };
export default {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  statSync,
  openSync,
  closeSync,
  fsyncSync,
  appendFileSync,
  readdirSync,
  promises,
};
