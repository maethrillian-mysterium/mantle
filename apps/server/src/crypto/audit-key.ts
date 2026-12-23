import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { readSecretRef, SecretRefError, type SecretRefOptions } from './secret-ref.js';

/** key_id = first 16 hex chars of SHA-256 over the public key's SPKI DER encoding. */
export function keyIdOf(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex').slice(0, 16);
}

/**
 * The audit signing key. The private key is held in a private field: it has no getter, toJSON() and
 * util.inspect() show only the key id, so logging the object cannot leak key material.
 */
export class AuditSigner {
  readonly #key: KeyObject;
  readonly keyId: string;
  readonly publicKey: KeyObject;

  constructor(privateKey: KeyObject) {
    if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
      throw new SecretRefError('audit signing key must be an Ed25519 private key');
    }
    this.#key = privateKey;
    this.publicKey = createPublicKey(privateKey);
    this.keyId = keyIdOf(this.publicKey);
  }

  /** Ed25519 signature (base64) over `message`. */
  sign(message: Buffer): string {
    return sign(null, message, this.#key).toString('base64');
  }

  toJSON(): { keyId: string } {
    return { keyId: this.keyId };
  }

  [inspect.custom](): string {
    return `AuditSigner { keyId: '${this.keyId}' }`;
  }
}

/**
 * Load the audit signing key from a secret reference (AC6.3), e.g. `file:/run/secrets/mantle_audit_key` holding a
 * PKCS#8 PEM Ed25519 private key. Refuses a file inside the database data directory (pass it in forbiddenDirs) or
 * one that other users can read. Errors never contain key material.
 */
export function loadAuditSigner(ref: string, opts: SecretRefOptions = {}): AuditSigner {
  const pem = readSecretRef(ref, opts);
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new SecretRefError('audit signing key is not a valid PEM private key');
  } finally {
    pem.fill(0);
  }
  return new AuditSigner(key);
}

/** Public keys the verifier accepts, by key_id. Several ids are allowed so rotated keys keep verifying. */
export type PublicKeySet = ReadonlyMap<string, KeyObject>;

export function publicKeySet(keys: readonly (KeyObject | string | Buffer)[]): PublicKeySet {
  const m = new Map<string, KeyObject>();
  for (const k of keys) {
    const ko = typeof k === 'string' || Buffer.isBuffer(k) ? createPublicKey(k) : k.type === 'private' ? createPublicKey(k) : k;
    if (ko.asymmetricKeyType !== 'ed25519') throw new Error('audit public keys must be Ed25519');
    m.set(keyIdOf(ko), ko);
  }
  return m;
}

export function verifySignature(keys: PublicKeySet, keyId: string, message: Buffer, signatureB64: string): boolean {
  const k = keys.get(keyId);
  if (!k) return false;
  try {
    return verify(null, message, k, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

/** The seqs a key may sign: from_seq inclusive, to_seq inclusive, or null for open-ended (the current key). */
export interface KeyRange {
  from_seq: number;
  to_seq: number | null;
}

export interface KeySet {
  keys: PublicKeySet;
  ranges: ReadonlyMap<string, KeyRange>;
}

export class KeySetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeySetError';
  }
}

/**
 * Parse a verifier key-set file (see docs/audit-chain.md):
 *   {"version": 1, "keys": [{"key_id": "<16 hex>", "public_key": "<SPKI PEM>", "from_seq": 1, "to_seq": 1000}, ...]}
 * to_seq may be omitted or null (open). key_id must match the public key. Unknown fields are refused.
 */
export function parseKeySet(text: string): KeySet {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new KeySetError('key set is not valid JSON');
  }
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(j) || j['version'] !== 1 || !Array.isArray(j['keys']) || j['keys'].length === 0 || Object.keys(j).some((k) => k !== 'version' && k !== 'keys')) {
    throw new KeySetError('key set must be {"version": 1, "keys": [...]} with at least one key');
  }
  const keys = new Map<string, KeyObject>();
  const ranges = new Map<string, KeyRange>();
  const seqOk = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;
  (j['keys'] as unknown[]).forEach((e, i) => {
    const at = `key set entry ${i}`;
    if (!isObj(e) || Object.keys(e).some((k) => !['key_id', 'public_key', 'from_seq', 'to_seq'].includes(k))) throw new KeySetError(`${at}: unknown or missing fields`);
    if (typeof e['key_id'] !== 'string' || typeof e['public_key'] !== 'string') throw new KeySetError(`${at}: key_id and public_key must be strings`);
    let ko: KeyObject;
    try {
      ko = createPublicKey(e['public_key']);
    } catch {
      throw new KeySetError(`${at}: public_key is not a valid PEM public key`);
    }
    if (ko.asymmetricKeyType !== 'ed25519') throw new KeySetError(`${at}: public_key must be Ed25519`);
    const id = keyIdOf(ko);
    if (id !== e['key_id']) throw new KeySetError(`${at}: key_id does not match public_key`);
    if (keys.has(id)) throw new KeySetError(`${at}: duplicate key_id ${id}`);
    const from = e['from_seq'];
    const to = e['to_seq'] ?? null;
    if (!seqOk(from) || (to !== null && (!seqOk(to) || to < from))) throw new KeySetError(`${at}: from_seq must be an integer >= 1 and to_seq null or >= from_seq`);
    keys.set(id, ko);
    ranges.set(id, { from_seq: from, to_seq: to });
  });
  return { keys, ranges };
}
