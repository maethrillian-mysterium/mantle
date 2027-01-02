import { createHash, createPublicKey } from 'node:crypto';
import { chownSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { keyIdOf, loadAuditSigner } from '../src/crypto/audit-key.js';
import { assertSecretFileStat, SecretRefError } from '../src/crypto/secret-ref.js';
import { tempKey } from './helpers/keys.js';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((f) => f()));
const key = (...a: Parameters<typeof tempKey>) => {
  const k = tempKey(...a);
  cleanups.push(k.cleanup);
  return k;
};

describe('audit signing key loader (AC6.3)', () => {
  it('loads an Ed25519 PEM by file: reference; key_id = first 16 hex of SHA-256(SPKI DER)', () => {
    const k = key(0o600);
    const s = loadAuditSigner(k.ref);
    const der = createPublicKey(k.pem).export({ type: 'spki', format: 'der' });
    expect(s.keyId).toBe(createHash('sha256').update(der).digest('hex').slice(0, 16));
    expect(s.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(keyIdOf(s.publicKey)).toBe(s.keyId);
  });

  it('accepts 0400 and 0440', () => {
    expect(() => loadAuditSigner(key(0o400).ref)).not.toThrow();
    expect(() => loadAuditSigner(key(0o440).ref)).not.toThrow();
  });

  it('RED-PROOF: refuses a world-readable key file', () => {
    expect(() => loadAuditSigner(key(0o644).ref)).toThrow(/other users/);
    expect(() => loadAuditSigner(key(0o604).ref)).toThrow(SecretRefError);
  });

  it('RED-PROOF L5: refuses a key file owned by another user (not the process uid, not root)', () => {
    const uid = 1000;
    const st = (mode: number, owner: number) => ({ mode: 0o100000 | mode, uid: owner, isFile: () => true });
    expect(() => assertSecretFileStat(st(0o400, 1001), uid)).toThrow(/owned/);
    expect(() => assertSecretFileStat(st(0o400, uid), uid)).not.toThrow();
    expect(() => assertSecretFileStat(st(0o400, 0), uid)).not.toThrow();
    expect(() => assertSecretFileStat(st(0o604, uid), uid)).toThrow(/other users/);
    expect(() => assertSecretFileStat({ mode: 0o40700, uid, isFile: () => false }, uid)).toThrow(/regular file/);
  });

  it.skipIf(process.getuid?.() !== 0)('RED-PROOF L5: refuses a real key file owned by another user (root only)', () => {
    const k = key(0o600);
    chownSync(k.file, 65534, 65534);
    expect(() => loadAuditSigner(k.ref)).toThrow(/owned/);
  });

  it('refuses a device file', () => {
    expect(() => loadAuditSigner('file:/dev/null')).toThrow(SecretRefError);
  });

  it('refuses a group-writable key file', () => {
    expect(() => loadAuditSigner(key(0o660).ref)).toThrow(/group-writable/);
  });

  it('refuses a key inside the database data directory, also via a symlink', () => {
    const k = key(0o600);
    expect(() => loadAuditSigner(k.ref, { forbiddenDirs: [k.dir] })).toThrow(/forbidden directory/);
    const outside = key(0o600);
    const link = join(outside.dir, 'link');
    symlinkSync(k.file, link);
    expect(() => loadAuditSigner(`file:${link}`, { forbiddenDirs: [k.dir] })).toThrow(/forbidden directory/);
    // A sibling directory with a common prefix is not "inside".
    const sib = `${k.dir}-sibling`;
    mkdirSync(sib);
    cleanups.push(() => rmSync(sib, { recursive: true, force: true }));
    expect(() => loadAuditSigner(k.ref, { forbiddenDirs: [sib] })).not.toThrow();
  });

  it('refuses non-file references, relative paths, directories and missing files', () => {
    const k = key(0o600);
    for (const ref of ['env:MANTLE_KEY', 'file:relative/key', `file:${k.dir}`, `file:${k.dir}/missing`, k.file]) {
      expect(() => loadAuditSigner(ref)).toThrow(SecretRefError);
    }
  });

  it('refuses a non-Ed25519 key', () => {
    expect(() => loadAuditSigner(key(0o600, 'rsa').ref)).toThrow(/Ed25519/);
  });

  it('never puts key material in errors, JSON or inspect output', () => {
    const k = key(0o600);
    const body = k.pem.split('\n')[1] ?? '';
    expect(body.length).toBeGreaterThan(10);
    const s = loadAuditSigner(k.ref);
    expect(JSON.stringify(s)).not.toContain(body);
    expect(inspect(s, { showHidden: true, depth: 10 })).not.toContain(body);
    expect(Object.keys(s)).not.toContain('privateKey');
    // Garbage that is not a PEM: the error does not echo the file.
    const bad = key(0o600);
    writeFileSync(bad.file, 'canary-not-a-key-0123456789');
    let msg = '';
    try {
      loadAuditSigner(bad.ref);
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toMatch(/not a valid PEM/);
    expect(msg).not.toContain('canary-not-a-key');
    // A world-readable file is refused before it is read.
    const wr = key(0o644);
    try {
      loadAuditSigner(wr.ref);
    } catch (e) {
      expect(String(e)).not.toContain(wr.pem.split('\n')[1] ?? 'x');
    }
  });
});
