import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { main as auditVerifyMain } from '../src/cli/audit-verify.js';
import { loadConfig } from '../src/config.js';

describe('round-3 review fixes', () => {
  it('B1: the production logger (no test stream) emits info, so the audit_checkpoint anchor line is not dropped', async () => {
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }));
    expect(app.log.level).toBe('info');
    await app.close();
  });

  it('M2: --offbox with an empty value is a usage error (exit 2), not a silently skipped check', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const code = await auditVerifyMain(['--public-key', '/nonexistent.pem', '--checkpoint-dir', '/tmp', '--offbox', '']);
      expect(code).toBe(2);
      expect(err.mock.calls.flat().join(' ')).toMatch(/--offbox/);
    } finally {
      err.mockRestore();
    }
  });
});

describe('request logging', () => {
  it('logs only allowlisted request headers (no proxy-authorization or unknown token headers)', async () => {
    const lines: string[] = [];
    const app = await buildApp(loadConfig({ MANTLE_AUDIT_KEY_REF: 'ref' }), { logStream: { write: (m: string) => void lines.push(m) } });
    await app.inject({ method: 'GET', url: '/livez', headers: { 'proxy-authorization': 'Basic c2VjcmV0', 'x-future-token': 'tok', 'user-agent': 'ua' } });
    await app.close();
    const all = lines.join('');
    expect(all).toContain('"user-agent":"ua"');
    expect(all).not.toContain('c2VjcmV0');
    expect(all).not.toContain('x-future-token');
  });
});
