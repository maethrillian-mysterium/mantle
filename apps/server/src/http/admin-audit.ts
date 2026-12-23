import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuditRow } from '../store/audit.js';
import { type AuditQuery, AuditQueryError } from '../store/audit-query.js';

/** The authenticated human, set by the session verifier (slice 4). Absent means not authenticated. */
export interface Principal {
  sub: string;
  roles: readonly string[];
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export type AuditQueryFn = (q: AuditQuery) => Promise<AuditRow[]>;

const FORBIDDEN = { error: { code: 'forbidden', message: 'Admin role required' } };
const STRING_KEYS = ['actor', 'source', 'action', 'outcome', 'from', 'to'] as const;
const INT_KEYS = { after_seq: 'afterSeq', limit: 'limit' } as const;

/** Second gate after route auth: the route needs an admin principal, so a session verifier alone is not enough. */
export async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!request.principal?.roles.includes('admin')) await reply.code(403).send(FORBIDDEN);
}

export function parseAuditQuery(raw: Record<string, unknown>): AuditQuery {
  const q: AuditQuery = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') throw new AuditQueryError(`${k} must be given once`);
    if ((STRING_KEYS as readonly string[]).includes(k)) {
      if (v.length < 1 || v.length > 256) throw new AuditQueryError(`${k} must be 1..256 characters`);
      q[k as (typeof STRING_KEYS)[number]] = v;
    } else if (Object.hasOwn(INT_KEYS, k)) {
      if (!/^\d{1,15}$/.test(v)) throw new AuditQueryError(`${k} must be a non-negative integer`);
      q[INT_KEYS[k as keyof typeof INT_KEYS]] = Number(v);
    } else {
      throw new AuditQueryError(`unknown query parameter ${k}`);
    }
  }
  return q;
}

/** GET /v1/admin/audit (AC6.4): session auth (route-auth guard) plus the admin role. */
export function registerAdminAuditRoute(app: FastifyInstance, query: AuditQueryFn | undefined): void {
  app.get('/v1/admin/audit', { config: { auth: 'session' }, preHandler: requireAdmin }, async (request, reply) => {
    let q: AuditQuery;
    try {
      q = parseAuditQuery(request.query as Record<string, unknown>);
    } catch (e) {
      if (e instanceof AuditQueryError) return reply.code(400).send({ error: { code: 'bad_request', message: e.message } });
      throw e;
    }
    if (!query) return reply.code(503).send({ error: { code: 'unavailable', message: 'Audit store not configured' } });
    try {
      const entries = await query(q);
      return { entries, next_after_seq: entries.at(-1)?.seq ?? null };
    } catch (e) {
      if (e instanceof AuditQueryError) return reply.code(400).send({ error: { code: 'bad_request', message: e.message } });
      throw e;
    }
  });
}
