import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';

/** Requests allowed per client IP (IPv6: per /64) and minute, over all routes together. */
export const MAX_REQUESTS_PER_MINUTE = 300;

const RATE_LIMITED = { error: { code: 'rate_limited', message: 'Too many requests' } };

/**
 * Limits every routed request per IP (ADR-0002), unknown URLs included. Malformed URLs (400) and over-long parameters
 * (414) get Fastify's own answer before any hook runs. Call before installRouteAuthGuard: hooks run in the order they
 * are added, so the limit also covers requests that the guard refuses, such as guessed API keys. The plugin's own global
 * mode adds route-level hooks, which run after the guard and never see those requests.
 * CodeQL only checks that the plugin is registered; test/rate-limit.test.ts proves that it limits.
 */
export async function installRateLimit(app: FastifyInstance): Promise<void> {
  await app.register(rateLimit, { global: false, max: MAX_REQUESTS_PER_MINUTE, timeWindow: '1 minute' });
  const consume = app.createRateLimit();
  app.addHook('onRequest', async (request, reply) => {
    const limit = await consume(request);
    if (limit.isAllowed || !limit.isExceeded) return;
    return reply.code(429).header('retry-after', limit.ttlInSeconds).send(RATE_LIMITED);
  });
}
