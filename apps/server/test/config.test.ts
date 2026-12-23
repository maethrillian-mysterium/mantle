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
  it('requires a checkpoint dir when a store is configured, and never shows the DB reference', () => {
    expect(() => loadConfig({ ...good, MANTLE_DATABASE_URL_REF: 'file:/run/secrets/db', MANTLE_DB_DATA_DIR: '/var/lib/postgresql' })).toThrow(/MANTLE_AUDIT_CHECKPOINT_DIR/);
    const c = loadConfig({ ...good, MANTLE_DATABASE_URL_REF: 'file:/run/secrets/db', MANTLE_AUDIT_CHECKPOINT_DIR: '/var/lib/mantle/cp', MANTLE_DB_DATA_DIR: '/var/lib/postgresql' });
    expect(c).toMatchObject({ databaseUrlRef: 'file:/run/secrets/db', checkpointDir: '/var/lib/mantle/cp', dbDataDir: '/var/lib/postgresql' });
    expect(JSON.stringify(describeConfig(c))).not.toContain('/run/secrets/db');
  });
  it('RED-PROOF M3: refuses a store without MANTLE_DB_DATA_DIR', () => {
    expect(() => loadConfig({ ...good, MANTLE_DATABASE_URL_REF: 'file:/run/secrets/db', MANTLE_AUDIT_CHECKPOINT_DIR: '/var/lib/mantle/cp' })).toThrow(/MANTLE_DB_DATA_DIR/);
    expect(() => loadConfig({ ...good, MANTLE_DATABASE_URL_REF: 'file:/run/secrets/db', MANTLE_AUDIT_CHECKPOINT_DIR: '/var/lib/mantle/cp', MANTLE_DB_DATA_DIR: '  ' })).toThrow(ConfigError);
  });
});
