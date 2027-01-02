import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { AuditQuery } from '../src/store/audit-query.js';

const config = loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' });

describe('GET /v1/admin/audit (AC6.4)', () => {
  it('is registered with auth: session', async () => {
    const app = await buildApp(config);
    await app.ready();
    expect(app.routeTable.find((r) => r.url === '/v1/admin/audit')).toEqual({ method: 'GET', url: '/v1/admin/audit', auth: 'session' });
    await app.close();
  });

  it('returns 401 anonymously until sessions exist (slice 4) and never runs the query', async () => {
    let ran = false;
    const app = await buildApp(config, { auditQuery: async () => ((ran = true), []) });
    const res = await app.inject({ method: 'GET', url: '/v1/admin/audit?actor=user:a' });
    expect(res.statusCode).toBe(401);
    expect(ran).toBe(false);
    await app.close();
  });

  it('returns 403 to an authenticated non-admin', async () => {
    let ran = false;
    const app = await buildApp(config, { auditQuery: async () => ((ran = true), []) });
    app.authVerifiers.set('session', (r) => ((r.principal = { sub: 'u1', roles: ['approver'] }), true));
    const res = await app.inject({ method: 'GET', url: '/v1/admin/audit' });
    expect(res.statusCode).toBe(403);
    expect(ran).toBe(false);
    await app.close();
  });

  it('passes filters through for an admin; validates input', async () => {
    const seen: AuditQuery[] = [];
    const app = await buildApp(config, { auditQuery: async (q) => (seen.push(q), []) });
    app.authVerifiers.set('session', (r) => ((r.principal = { sub: 'a1', roles: ['admin'] }), true));
    const ok = await app.inject({
      method: 'GET',
      url: '/v1/admin/audit?actor=user:alice&source=n8n:siem&outcome=rejected&from=2026-12-01&to=2026-12-31&limit=10&after_seq=2',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ entries: [], next_after_seq: null });
    expect(seen).toEqual([{ actor: 'user:alice', source: 'n8n:siem', outcome: 'rejected', from: '2026-12-01', to: '2026-12-31', limit: 10, afterSeq: 2 }]);
    // RED-PROOF L4: inherited Object.prototype names are not query parameters.
    for (const qs of ['bogus=1', 'limit=abc', 'actor=a&actor=b', 'toString=1', 'constructor=1', 'hasOwnProperty=1']) {
      expect((await app.inject({ method: 'GET', url: `/v1/admin/audit?${qs}` })).statusCode).toBe(400);
    }
    await app.close();
  });

  it('answers 503 for an admin when no store is configured', async () => {
    const app = await buildApp(config);
    app.authVerifiers.set('session', (r) => ((r.principal = { sub: 'a1', roles: ['admin'] }), true));
    expect((await app.inject({ method: 'GET', url: '/v1/admin/audit' })).statusCode).toBe(503);
    await app.close();
  });
});
