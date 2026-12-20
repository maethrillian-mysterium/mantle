import type { FastifyInstance, FastifyRequest, RouteOptions } from 'fastify';

export const AUTH_MODES = ['none', 'api_key', 'session'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: AuthMode;
  }
  interface FastifyInstance {
    routeTable: RouteRecord[];
    /** Explicit registry of per-mode verifiers. Empty in slice 1: session/api_key routes always 401. */
    authVerifiers: AuthVerifierRegistry;
  }
}

export type AuthVerifier = (request: FastifyRequest) => boolean | Promise<boolean>;
export type AuthVerifierRegistry = Map<Exclude<AuthMode, 'none'>, AuthVerifier>;

export interface RouteRecord {
  method: string;
  url: string;
  auth: AuthMode | undefined;
}

function isAuthMode(v: unknown): v is AuthMode {
  return typeof v === 'string' && (AUTH_MODES as readonly string[]).includes(v);
}

/** Throws if any record lacks a valid auth declaration. */
export function assertRoutesDeclareAuth(table: readonly RouteRecord[]): void {
  const bad = table.filter((r) => !isAuthMode(r.auth));
  if (bad.length > 0) {
    throw new Error(
      `Routes missing config.auth (${AUTH_MODES.join(' | ')}): ${bad.map((r) => `${r.method} ${r.url}`).join(', ')}`,
    );
  }
}

const UNAUTHORIZED = { error: { code: 'unauthorized', message: 'Authentication required' } };

/**
 * Installs the route-auth guard. Call before registering routes. Three layers:
 *  1. onRoute: registering a route without a valid config.auth throws.
 *  2. onReady: re-reads every route's live config.auth (catches later hooks that mutate it).
 *  3. onRequest (global): fail closed. Any mode other than 'none' is 401 unless a verifier for
 *     that mode is registered and accepts; missing/invalid config.auth at request time is 401.
 */
export function installRouteAuthGuard(app: FastifyInstance): void {
  app.decorate('routeTable', [] as RouteRecord[]);
  app.decorate('authVerifiers', new Map() as AuthVerifierRegistry);
  const liveOptions: RouteOptions[] = [];

  app.addHook('onRoute', (route: RouteOptions) => {
    const auth = (route.config as { auth?: unknown } | undefined)?.auth;
    const methods = Array.isArray(route.method) ? route.method.join(',') : route.method;
    const record: RouteRecord = { method: methods, url: route.url, auth: isAuthMode(auth) ? auth : undefined };
    assertRoutesDeclareAuth([record]);
    app.routeTable.push(record);
    liveOptions.push(route);
  });

  app.addHook('onReady', async () => {
    assertRoutesDeclareAuth(
      liveOptions.map((route) => ({
        method: Array.isArray(route.method) ? route.method.join(',') : route.method,
        url: route.url,
        auth: (route.config as { auth?: unknown } | undefined)?.auth as AuthMode | undefined,
      })),
    );
  });

  app.addHook('onRequest', async (request, reply) => {
    // Unmatched URLs reach only the fixed, data-free not-found handler (see buildApp).
    if (request.is404) return;
    const auth: unknown = request.routeOptions?.config?.auth;
    if (!isAuthMode(auth)) return reply.code(401).send(UNAUTHORIZED);
    if (auth === 'none') return;
    const verifier = app.authVerifiers.get(auth);
    if (!verifier || !(await verifier(request))) return reply.code(401).send(UNAUTHORIZED);
    return;
  });
}
