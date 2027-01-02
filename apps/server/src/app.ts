import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Config } from './config.js';
import { type AuditQueryFn, registerAdminAuditRoute } from './http/admin-audit.js';
import { installRateLimit } from './http/rate-limit.js';
import { installRouteAuthGuard } from './http/route-auth.js';
import type { CheckpointHealth } from './workers/checkpoint-writer.js';

export interface BuildAppOptions {
  /** Test hook: capture log output. */
  logStream?: { write(msg: string): void };
  /** Audit search backing GET /v1/admin/audit; the route answers 503 without it. */
  auditQuery?: AuditQueryFn;
  /** Liveness of background controls (the audit checkpoint writer); /healthz answers 503 when degraded. */
  health?: () => CheckpointHealth;
}

const LOGGED_HEADERS = ['user-agent', 'content-type', 'content-length', 'x-request-id'] as const;
function pickHeaders(h: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const k of LOGGED_HEADERS) {
    const v = h[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export async function buildApp(_config: Config, opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const options: FastifyServerOptions = {
    logger: {
      // info: the audit_checkpoint anchor line (docs/audit-chain.md) is logged at info and must reach the sink.
      level: 'info',
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.headers["idempotency-key"]',
        'res.headers["set-cookie"]',
      ],
      // Log the path only: query strings can carry tokens or alert data.
      serializers: {
        req(req) {
          return {
            method: req.method,
            url: (req.url ?? '').split('?')[0] ?? '',
            // Allowlist, not the whole header map: a token header added later must not reach the log.
            headers: pickHeaders(req.headers),
            remoteAddress: req.ip,
          };
        },
      },
      ...(opts.logStream ? { stream: opts.logStream } : {}),
    },
    bodyLimit: 64 * 1024,
  };
  const app = Fastify(options);

  await installRateLimit(app); // before the guard, so refused requests count too
  installRouteAuthGuard(app);

  // Fixed, data-free fallbacks, then lock the setters so nothing can later install a handler
  // that serves data anonymously (the not-found handler runs without route auth).
  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } }),
  );
  app.setErrorHandler((err: { statusCode?: number }, _req, reply) => {
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    return reply.code(status).send({
      error: { code: status === 500 ? 'internal_error' : 'bad_request', message: status === 500 ? 'Internal error' : 'Bad request' },
    });
  });
  const locked = (name: string) => () => {
    throw new Error(`${name} may only be set by the app factory (route-auth: not-found/error handlers run unauthenticated)`);
  };
  app.setNotFoundHandler = locked('setNotFoundHandler') as typeof app.setNotFoundHandler;
  app.setErrorHandler = locked('setErrorHandler') as typeof app.setErrorHandler;

  // Liveness: 200 while the process is up and serving. Point the orchestrator's liveness probe here, never at
  // /healthz, so a tamper-suspected (degraded) server is alerted on and kept running instead of restarted.
  app.get('/livez', { config: { auth: 'none' } }, async () => ({ status: 'ok' }));
  // Readiness/alerting. Fixed bodies only: { status: 'ok' } or { status: 'degraded', reason: <code> }. Never paths or error text.
  app.get('/healthz', { config: { auth: 'none' } }, async (_req, reply) => {
    const h = opts.health?.() ?? { status: 'ok' };
    return h.status === 'ok' ? { status: 'ok' } : reply.code(503).send({ status: 'degraded', reason: h.reason });
  });
  registerAdminAuditRoute(app, opts.auditQuery);

  return app;
}
