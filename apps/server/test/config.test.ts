import { describe, expect, it } from 'vitest';
import { ConfigError, describeConfig, loadConfig } from '../src/config.js';

const good = { MANTLE_AUDIT_KEY_REF: 'file:/run/secrets/audit_key', PORT: '9090' };

describe('loadConfig', () => {
  it('loads when required secret references are set', () => {
    const c = loadConfig(good);
    expect(c.auditKeyRef).toBe('file:/run/secrets/audit_key');
    expect(c.port).toBe(9090);
  });
  it('refuses to start when MANTLE_AUDIT_KEY_REF is unset', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/MANTLE_AUDIT_KEY_REF/);
  });
  it('treats empty / whitespace refs as unset', () => {
    expect(() => loadConfig({ MANTLE_AUDIT_KEY_REF: '   ' })).toThrow(ConfigError);
  });
  it('rejects an invalid PORT', () => {
    expect(() => loadConfig({ ...good, PORT: 'abc' })).toThrow(/PORT/);
  });
  it('never echoes other env values in errors or descriptions', () => {
    const env = { SOME_SECRET: 'hunter2-canary', DATABASE_PASSWORD: 'canary-pw', PORT: 'abc' };
    let msg = '';
    try {
      loadConfig(env);
    } catch (e) {
      msg = String(e);
    }
    expect(msg).not.toContain('hunter2-canary');
    expect(msg).not.toContain('canary-pw');
    const c = loadConfig(good);
    expect(JSON.stringify(describeConfig(c))).not.toContain('/run/secrets/audit_key');
  });
});
