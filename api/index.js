import { onRequest } from './_handler.js';
export const config = { runtime: 'edge' };
export default async function handler(req) {
  return onRequest({ request: req, env: {} });
}
