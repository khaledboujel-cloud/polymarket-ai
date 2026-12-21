// Generic stub for node modules imported by shared code but unused in the
// Workers runtime (node:http, node:https, node:child_process, node:os).
export default {};
export const hostname = () => 'cloudflare-workers';
export const execSync = () => '';
export const request = () => {
  throw new Error('node:http is not available in the Workers runtime');
};
export const createServer = request;
export const get = request;

export const parseArgs = () => {
  throw new Error('node:util parseArgs is not available in the Workers runtime');
};
