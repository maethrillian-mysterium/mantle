import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

describe('GET /healthz', () => {
  it('returns ok without auth', async () => {
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }));
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });
  it('RED-PROOF M2: answers 503 degraded when the audit checkpoint writer is unhealthy, without paths', async () => {
    let h: { status: 'ok' } | { status: 'degraded'; reason: 'audit_checkpoint_stale' } = { status: 'ok' };
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }), { health: () => h });
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    h = { status: 'degraded', reason: 'audit_checkpoint_stale' };
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', reason: 'audit_checkpoint_stale' });
    await app.close();
  });
  it('RED-PROOF N4: reports audit_tamper_suspected, while /livez stays 200 (readiness vs liveness)', async () => {
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }), { health: () => ({ status: 'degraded', reason: 'audit_tamper_suspected' }) });
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', reason: 'audit_tamper_suspected' });
    const live = await app.inject({ method: 'GET', url: '/livez' });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: 'ok' });
    await app.close();
  });
  it('does not log the authorization header', async () => {
    const lines: string[] = [];
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }), {
      logStream: { write: (s: string) => void lines.push(s) },
    });
    await app.inject({ method: 'GET', url: '/healthz', headers: { authorization: 'Bearer canary-token-123' } });
    await app.close();
    expect(lines.join('')).not.toContain('canary-token-123');
  });
});

describe('log redaction (L13)', () => {
  it('logs path only and redacts x-api-key / idempotency-key', async () => {
    const lines: string[] = [];
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }), {
      logStream: { write: (s: string) => void lines.push(s) },
    });
    await app.inject({
      method: 'GET',
      url: '/healthz?token=canary-query-456',
      headers: { 'x-api-key': 'canary-key-789', 'idempotency-key': 'canary-idem-000', cookie: 'a=canary-cookie' },
    });
    await app.close();
    const out = lines.join('');
    expect(out).toContain('/healthz');
    for (const c of ['canary-query-456', 'canary-key-789', 'canary-idem-000', 'canary-cookie']) {
      expect(out).not.toContain(c);
    }
  });
});
