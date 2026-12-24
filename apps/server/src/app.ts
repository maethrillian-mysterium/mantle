import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Config } from './config.js';
import { installRateLimit } from './http/rate-limit.js';
import { installRouteAuthGuard } from './http/route-auth.js';

export interface BuildAppOptions {
  /** Test hook: capture log output. */
  logStream?: { write(msg: string): void };
}

export async function buildApp(_config: Config, opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const options: FastifyServerOptions = {
    logger: {
      level: opts.logStream ? 'info' : 'warn',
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
            headers: req.headers,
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

  app.get('/healthz', { config: { auth: 'none' } }, async () => ({ status: 'ok' }));

  return app;
}
