import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AuditSigner, loadAuditSigner } from '../../src/crypto/audit-key.js';

/** A fresh Ed25519 key written to a 0600 temp file (generated per run; no key material is committed). */
export function tempKey(mode = 0o600, type: 'ed25519' | 'rsa' = 'ed25519'): { dir: string; file: string; ref: string; pem: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'mantle-key-'));
  const file = join(dir, 'audit_key');
  const { privateKey } =
    type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('rsa', { modulusLength: 3072 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  writeFileSync(file, pem, { mode });
  chmodSync(file, mode);
  return { dir, file, ref: `file:${file}`, pem, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function tempSigner(): { signer: AuditSigner; cleanup(): void } {
  const k = tempKey();
  const signer = loadAuditSigner(k.ref);
  return { signer, cleanup: k.cleanup };
}
