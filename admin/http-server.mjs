import { createServer } from 'node:http';

export const uploadIdleMs = 60_000;
const uploadDeadlineMs = 30 * 60_000;

export function createStationServer(handler) {
  return createServer({ headersTimeout: 10_000, requestTimeout: uploadDeadlineMs }, (req, res) => {
    // Node's requestTimeout is server-wide. Keep the shorter body deadline on
    // every other route, including when the station is served under a prefix.
    if (!req.complete && !(req.method === 'POST' && /\/transmit\/library\/upload$/.test(req.url.split('?')[0]))) {
      const timer = setTimeout(() => req.destroy(), 300_000).unref();
      const clear = () => clearTimeout(timer);
      req.once('end', clear);
      req.once('close', clear);
      res.once('close', clear);
    }
    return handler(req, res);
  });
}
