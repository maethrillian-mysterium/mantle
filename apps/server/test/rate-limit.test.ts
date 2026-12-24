import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MAX_REQUESTS_PER_MINUTE } from '../src/http/rate-limit.js';

describe('per-IP rate limit (ADR-0002)', () => {
  let app: FastifyInstance;
  let verified = 0;

  beforeEach(async () => {
    verified = 0;
    app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }));
    app.authVerifiers.set('api_key', () => ((verified += 1), false));
    app.get('/k', { config: { auth: 'api_key' } }, async () => ({ secret: 1 }));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  const get = (url: string, remoteAddress = '192.0.2.1') => app.inject({ method: 'GET', url, remoteAddress });
  const useUp = async (url: string, remoteAddress?: string) => {
    for (let i = 0; i < MAX_REQUESTS_PER_MINUTE; i += 1) expect((await get(url, remoteAddress)).statusCode).not.toBe(429);
  };

  it('allows 300 requests a minute', () => expect(MAX_REQUESTS_PER_MINUTE).toBe(300));

  it('answers 429 with Retry-After once the limit is used up', async () => {
    await useUp('/healthz');
    const res = await get('/healthz');
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 'rate_limited', message: 'Too many requests' } });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('counts refused credentials and stops before the verifier runs', async () => {
    await useUp('/k');
    expect(verified).toBe(MAX_REQUESTS_PER_MINUTE);
    expect((await get('/k')).statusCode).toBe(429);
    expect(verified).toBe(MAX_REQUESTS_PER_MINUTE);
  });

  it('covers unknown URLs, and all routes share one limit', async () => {
    await useUp('/nope');
    expect((await get('/nope')).statusCode).toBe(429);
    expect((await get('/healthz')).statusCode).toBe(429);
  });

  it('limits each address on its own, and an IPv6 /64 as one', async () => {
    await useUp('/healthz', '2001:db8::1');
    expect((await get('/healthz', '2001:db8::2')).statusCode).toBe(429);
    expect((await get('/healthz', '192.0.2.2')).statusCode).toBe(200);
    expect((await get('/healthz', '2001:db8::1')).statusCode).toBe(429); // another address did not reset it
  });

  it('ignores X-Forwarded-For, which a client can forge', async () => {
    await useUp('/healthz');
    const res = await app.inject({ url: '/healthz', remoteAddress: '192.0.2.1', headers: { 'x-forwarded-for': '198.51.100.9' } });
    expect(res.statusCode).toBe(429);
  });

  it('allows requests again after a minute, not before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await useUp('/healthz');
    vi.setSystemTime(start + 59_000);
    expect((await get('/healthz')).statusCode).toBe(429);
    vi.setSystemTime(start + 61_000);
    expect((await get('/healthz')).statusCode).toBe(200);
  });
});
