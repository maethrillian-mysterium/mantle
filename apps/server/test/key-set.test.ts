import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyIdOf, parseKeySet } from '../src/crypto/audit-key.js';

const pub = () => {
  const { publicKey } = generateKeyPairSync('ed25519');
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), id: keyIdOf(publicKey) };
};

describe('verifier key set file (M4)', () => {
  it('parses keys with validity ranges (to_seq optional = open)', () => {
    const a = pub();
    const b = pub();
    const ks = parseKeySet(JSON.stringify({ version: 1, keys: [
      { key_id: a.id, public_key: a.pem, from_seq: 1, to_seq: 100 },
      { key_id: b.id, public_key: b.pem, from_seq: 101 },
    ] }));
    expect([...ks.keys.keys()].sort()).toEqual([a.id, b.id].sort());
    expect(ks.ranges.get(a.id)).toEqual({ from_seq: 1, to_seq: 100 });
    expect(ks.ranges.get(b.id)).toEqual({ from_seq: 101, to_seq: null });
  });

  it('refuses malformed sets: wrong key_id, bad ranges, duplicates, unknown fields, non-Ed25519', () => {
    const a = pub();
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const bad = [
      'not json',
      JSON.stringify({ version: 2, keys: [] }),
      JSON.stringify({ version: 1, keys: [] }),
      JSON.stringify({ version: 1, keys: [{ key_id: '0'.repeat(16), public_key: a.pem, from_seq: 1 }] }),
      JSON.stringify({ version: 1, keys: [{ key_id: a.id, public_key: a.pem, from_seq: 0 }] }),
      JSON.stringify({ version: 1, keys: [{ key_id: a.id, public_key: a.pem, from_seq: 5, to_seq: 4 }] }),
      JSON.stringify({ version: 1, keys: [{ key_id: a.id, public_key: a.pem, from_seq: 1.5 }] }),
      JSON.stringify({ version: 1, keys: [{ key_id: a.id, public_key: a.pem, from_seq: 1, extra: 1 }] }),
      JSON.stringify({ version: 1, keys: [{ key_id: a.id, public_key: a.pem, from_seq: 1 }, { key_id: a.id, public_key: a.pem, from_seq: 2 }] }),
      JSON.stringify({ version: 1, keys: [{ key_id: 'x', public_key: rsa, from_seq: 1 }] }),
    ];
    for (const b of bad) expect(() => parseKeySet(b), b.slice(0, 80)).toThrow();
  });
});
