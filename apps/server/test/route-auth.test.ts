import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { assertRoutesDeclareAuth, type RouteRecord } from '../src/http/route-auth.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' });

describe('route auth enumeration (AC3.4)', () => {
  it('every registered route declares config.auth', async () => {
    const app = await buildApp(config);
    await app.ready();
    expect(app.routeTable.length).toBeGreaterThan(0);
    expect(() => assertRoutesDeclareAuth(app.routeTable)).not.toThrow();
    for (const r of app.routeTable) expect(['none', 'api_key', 'session']).toContain(r.auth);
    expect(app.routeTable.map((r) => r.url)).toContain('/healthz');
    await app.close();
  });

  it('RED-PROOF: the enumerator fails on a route table entry lacking auth', () => {
    const bad: RouteRecord[] = [{ method: 'GET', url: '/ok', auth: 'none' }, { method: 'GET', url: '/naked', auth: undefined }];
    expect(() => assertRoutesDeclareAuth(bad)).toThrow(/\/naked/);
  });

  it('RED-PROOF: registering a route without config.auth is caught', async () => {
    const app = await buildApp(config);
    await expect(
      (async () => {
        app.get('/naked', async () => ({ ok: true }));
        await app.ready();
      })(),
    ).rejects.toThrow(/auth/);
  });

  it('RED-PROOF: an invalid auth value is caught', async () => {
    const app = await buildApp(config);
    await expect(
      (async () => {
        app.get('/weird', { config: { auth: 'anything' as never } }, async () => ({}));
        await app.ready();
      })(),
    ).rejects.toThrow(/auth/);
  });

  it('a route with explicit auth registers fine', async () => {
    const app = await buildApp(config);
    app.get('/x', { config: { auth: 'session' } }, async () => ({ ok: true }));
    await app.ready();
    expect(app.routeTable.find((r) => r.url === '/x')?.auth).toBe('session');
    await app.close();
  });
});

describe('request-time enforcement (H1, M4)', () => {
  const anon = async (app: FastifyInstance, url: string) => {
    const res = await app.inject({ method: 'GET', url });
    await app.close();
    return res;
  };

  it('session route returns 401 anonymously and never runs the handler', async () => {
    const app = await buildApp(config);
    let ran = false;
    app.get('/s', { config: { auth: 'session' } }, async () => ((ran = true), { secret: 1 }));
    const res = await anon(app, '/s');
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('secret');
    expect(ran).toBe(false);
  });

  it('api_key route returns 401 anonymously', async () => {
    const app = await buildApp(config);
    app.get('/k', { config: { auth: 'api_key' } }, async () => ({ secret: 1 }));
    expect((await anon(app, '/k')).statusCode).toBe(401);
  });

  it('auth: none route stays public', async () => {
    const app = await buildApp(config);
    app.get('/p', { config: { auth: 'none' } }, async () => ({ ok: 1 }));
    expect((await anon(app, '/p')).statusCode).toBe(200);
  });

  it('a registered verifier is the only way past a non-none mode', async () => {
    const app = await buildApp(config);
    app.authVerifiers.set('api_key', (r) => r.headers['x-test'] === 'yes');
    app.get('/k', { config: { auth: 'api_key' } }, async () => ({ ok: 1 }));
    expect((await app.inject({ method: 'GET', url: '/k' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/k', headers: { 'x-test': 'yes' } })).statusCode).toBe(200);
    await app.close();
  });

  it('the registry is empty in slice 1', async () => {
    const app = await buildApp(config);
    expect(app.authVerifiers.size).toBe(0);
  });

  it('M4: a later onRoute hook that REPLACES config (auth gone) is rejected at startup', async () => {
    const app = await buildApp(config);
    app.addHook('onRoute', (route) => {
      route.config = {};
    });
    await expect(
      (async () => {
        app.get('/m4', { config: { auth: 'session' } }, async () => ({ secret: 1 }));
        await app.ready();
      })(),
    ).rejects.toThrow(/auth/);
  });

  it('M4: config.auth stripped at runtime (past onReady) fails closed with 401 on the next request', async () => {
    const app = await buildApp(config);
    app.addHook('preHandler', async (request) => {
      delete (request.routeOptions.config as { auth?: unknown }).auth;
    });
    app.get('/m4c', { config: { auth: 'none' } }, async () => ({ secret: 1 }));
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/m4c' })).statusCode).toBe(200);
    const res = await app.inject({ method: 'GET', url: '/m4c' });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('secret');
    await app.close();
  });

  it('M4: a later onRoute hook that strips config.auth in place is caught (registration or onReady)', async () => {
    const app = await buildApp(config);
    app.addHook('onRoute', (route) => {
      delete (route.config as { auth?: unknown }).auth;
    });
    await expect(
      (async () => {
        app.get('/m4b', { config: { auth: 'none' } }, async () => ({ ok: 1 }));
        await app.ready();
      })(),
    ).rejects.toThrow(/auth/);
  });
});

describe('not-found / error handlers cannot serve data anonymously (M3)', () => {
  it('unknown path returns the fixed 404 body', async () => {
    const app = await buildApp(config);
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    await app.close();
  });

  it('a custom not-found handler cannot be registered after the factory', async () => {
    const app = await buildApp(config);
    expect(() => app.setNotFoundHandler(async () => ({ leaked: 1 }))).toThrow(/app factory/);
  });

  it('a custom error handler cannot be registered after the factory', async () => {
    const app = await buildApp(config);
    expect(() => app.setErrorHandler(async () => ({ leaked: 1 }))).toThrow(/app factory/);
  });

  it('handler errors return a generic body without the message', async () => {
    const app = await buildApp(config);
    app.get('/boom', { config: { auth: 'none' } }, async () => {
      throw new Error('db password is hunter2');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('hunter2');
    await app.close();
  });
});
