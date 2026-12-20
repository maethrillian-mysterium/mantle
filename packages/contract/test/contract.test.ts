import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  validateCreateRequest,
  validateCallbackPayload,
  validatePolicy,
  validateCreateResponse,
  validateRequestStatus,
} from '../src/index.js';

const validCreate = {
  spec_version: '1',
  type: 'approval.binary',
  source: { platform: 'n8n', workflow_id: 'siem-v2-triage', workflow_name: 'SIEM v2 triage', execution_id: '48213' },
  title: 'Push verdict: benign (alert 9931)',
  summary: 'Agent marked impossible-travel alert benign: VPN egress.',
  severity: 'high',
  policy: 'shadow-vote',
  context: { sensitive: true, fields: { user: 'x', src_ip: '10.0.0.1' } },
  agent_verdict: { label: 'benign', confidence: 0.82, rationale: 'r', trace_id: 't' },
  callback: {
    url: 'https://n8n.example/webhook-waiting/48213?signature=abc',
    auth: { mode: 'header', secret_ref: 'n8n-wait-header' },
  },
  expires_at: null,
};

describe('openapi document', () => {
  const doc = parse(readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8')) as {
    openapi: string;
    paths: Record<string, Record<string, unknown>>;
  };
  it('is OpenAPI 3.1 with the ADR-0002 operations', () => {
    expect(doc.openapi).toMatch(/^3\.1\./);
    expect(doc.paths['/v1/requests']?.['post']).toBeDefined();
    expect(doc.paths['/v1/requests/{id}']?.['get']).toBeDefined();
    expect(doc.paths['/v1/requests/{id}/cancel']?.['post']).toBeDefined();
  });
});

describe('create request', () => {
  it('accepts the ADR-0002 example', () => {
    expect(validateCreateRequest(validCreate).ok).toBe(true);
  });
  it('accepts a minimal request', () => {
    const { agent_verdict: _a, context: _c, policy: _p, ...min } = validCreate;
    expect(validateCreateRequest(min).ok).toBe(true);
  });
  it.each([
    ['unknown type', { type: 'approval.weird' }],
    ['bad severity', { severity: 'urgent' }],
    ['missing title', { title: undefined }],
    ['wrong spec_version', { spec_version: '2' }],
    ['file: callback url', { callback: { url: 'file:///etc/passwd', auth: { mode: 'none' } } }],
    ['gopher: callback url', { callback: { url: 'gopher://h/x', auth: { mode: 'none' } } }],
    ['userinfo callback url', { callback: { url: 'https://user:pass@host.example/h', auth: { mode: 'none' } } }],
    ['user-only userinfo callback url', { callback: { url: 'https://user@host.example/h', auth: { mode: 'none' } } }],
    ['overlong callback url', { callback: { url: 'https://h.example/' + 'a'.repeat(2048), auth: { mode: 'none' } } }],
    ['header auth without secret_ref', { callback: { url: 'https://h.example/x', auth: { mode: 'header' } } }],
    ['jwt auth without secret_ref', { callback: { url: 'https://h.example/x', auth: { mode: 'jwt' } } }],
    ['51 context fields', { context: { fields: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 1])) } }],
    ['nested object context value', { context: { fields: { a: { b: 1 } } } }],
    ['array context value', { context: { fields: { a: [1] } } }],
    ['overlong string context value', { context: { fields: { a: 'x'.repeat(4097) } } }],
    ['non-uri callback url', { callback: { url: 'nope', auth: { mode: 'header', secret_ref: 'x' } } }],
    ['unknown top-level field', { surprise: 1 }],
    ['confidence out of range', { agent_verdict: { label: 'benign', confidence: 1.5 } }],
  ])('rejects %s', (_n, patch) => {
    const r = validateCreateRequest({ ...validCreate, ...patch });
    expect(r.ok).toBe(false);
  });
});

describe('create request: accepted edge cases', () => {
  it('accepts http/https callback, auth none without secret_ref, scalar fields', () => {
    expect(
      validateCreateRequest({
        ...validCreate,
        callback: { url: 'http://n8n.lan:5678/webhook-waiting/1?x=a@b', auth: { mode: 'none' } },
        context: { fields: { s: 'x'.repeat(4096), n: 1.5, b: true, z: null } },
      }).ok,
    ).toBe(true);
  });
  it('accepts exactly 50 context fields', () => {
    const fields = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 1]));
    expect(validateCreateRequest({ ...validCreate, context: { fields } }).ok).toBe(true);
  });
});

describe('create response', () => {
  it('accepts the 201 body', () => {
    expect(
      validateCreateResponse({ request_id: 'req_1', status: 'pending', expires_at: '2026-12-20T05:40:00Z' }).ok,
    ).toBe(true);
  });
});

describe('callback payload', () => {
  const approved = {
    request_id: 'req_1',
    outcome: 'approved',
    decided_by: { sub: 's', name: 'N' },
    decided_at: '2026-12-20T05:40:00Z',
    rationale: null,
    spec_version: '1',
  };
  it('accepts approved', () => expect(validateCallbackPayload(approved).ok).toBe(true));
  it('accepts timed_out with expiry_action', () => {
    const { decided_by: _d, ...rest } = approved;
    expect(
      validateCallbackPayload({ ...rest, outcome: 'timed_out', expiry_action: 'expire_no_decision' }).ok,
    ).toBe(true);
  });
  it('rejects timed_out without expiry_action', () => {
    const { decided_by: _d, ...rest } = approved;
    expect(validateCallbackPayload({ ...rest, outcome: 'timed_out' }).ok).toBe(false);
  });
  it('rejects expiry_action approve', () => {
    const { decided_by: _d, ...rest } = approved;
    expect(validateCallbackPayload({ ...rest, outcome: 'timed_out', expiry_action: 'approve' }).ok).toBe(false);
  });
  it.each(['approved', 'rejected'])('rejects %s without decided_by', (outcome) => {
    const { decided_by: _d, ...rest } = approved;
    expect(validateCallbackPayload({ ...rest, outcome }).ok).toBe(false);
  });
  it('accepts rejected with decided_by', () => {
    expect(validateCallbackPayload({ ...approved, outcome: 'rejected' }).ok).toBe(true);
  });
  it.each(['timed_out', 'cancelled'])('rejects %s carrying decided_by', (outcome) => {
    const extra = outcome === 'timed_out' ? { expiry_action: 'reject' } : {};
    expect(validateCallbackPayload({ ...approved, outcome, ...extra }).ok).toBe(false);
  });
  it('accepts cancelled without decided_by', () => {
    const { decided_by: _d, ...rest } = approved;
    expect(validateCallbackPayload({ ...rest, outcome: 'cancelled' }).ok).toBe(true);
  });
  it.each(['approved', 'rejected', 'cancelled'])('forbids expiry_action on %s', (outcome) => {
    const base = outcome === 'cancelled' ? (({ decided_by: _d, ...r }) => r)(approved) : approved;
    expect(validateCallbackPayload({ ...base, outcome, expiry_action: 'reject' }).ok).toBe(false);
  });
  it('rejects empty decided_by.sub', () => {
    expect(validateCallbackPayload({ ...approved, decided_by: { sub: '', name: 'N' } }).ok).toBe(false);
  });
  it('rejects unknown outcome', () => {
    expect(validateCallbackPayload({ ...approved, outcome: 'maybe' }).ok).toBe(false);
  });
});

describe('policy schema (AC5.3: no approve-on-expiry)', () => {
  const base = { name: 'shadow-vote', expiry_after_seconds: 3600, expiry_action: 'reject' };
  it.each(['reject', 'expire_no_decision'])('accepts expiry_action %s', (a) => {
    expect(validatePolicy({ ...base, expiry_action: a }).ok).toBe(true);
  });
  it('rejects expiry_action approve', () => {
    expect(validatePolicy({ ...base, expiry_action: 'approve' }).ok).toBe(false);
  });
  it('rejects expiry_action approved / empty / missing', () => {
    expect(validatePolicy({ ...base, expiry_action: 'approved' }).ok).toBe(false);
    expect(validatePolicy({ ...base, expiry_action: '' }).ok).toBe(false);
    expect(validatePolicy({ name: 'x', expiry_after_seconds: 5 }).ok).toBe(false);
  });
});

describe('request status (M5)', () => {
  const pending = { request_id: 'req_1', status: 'pending', expires_at: null };
  it('accepts pending without outcome', () => expect(validateRequestStatus(pending).ok).toBe(true));
  it('rejects pending carrying an outcome', () => {
    expect(validateRequestStatus({ ...pending, outcome: 'approved' }).ok).toBe(false);
  });
  it.each(['approved', 'rejected', 'cancelled'])('requires outcome for %s', (status) => {
    expect(validateRequestStatus({ request_id: 'req_1', status }).ok).toBe(false);
    expect(validateRequestStatus({ request_id: 'req_1', status, outcome: status }).ok).toBe(true);
  });
  it('timed_out requires outcome and expiry_action', () => {
    const t = { request_id: 'req_1', status: 'timed_out' };
    expect(validateRequestStatus(t).ok).toBe(false);
    expect(validateRequestStatus({ ...t, outcome: 'timed_out' }).ok).toBe(false);
    expect(validateRequestStatus({ ...t, outcome: 'timed_out', expiry_action: 'reject' }).ok).toBe(true);
  });
  it('forbids expiry_action on non-timed_out outcomes', () => {
    expect(validateRequestStatus({ request_id: 'req_1', status: 'approved', outcome: 'approved', expiry_action: 'reject' }).ok).toBe(false);
  });
  it('receiver_gone records the outcome it tried to deliver', () => {
    expect(validateRequestStatus({ request_id: 'req_1', status: 'receiver_gone' }).ok).toBe(false);
    expect(validateRequestStatus({ request_id: 'req_1', status: 'receiver_gone', outcome: 'approved' }).ok).toBe(true);
  });
  it('rejects expiry_action approve', () => {
    expect(validateRequestStatus({ request_id: 'req_1', status: 'timed_out', outcome: 'timed_out', expiry_action: 'approve' }).ok).toBe(false);
  });
});
