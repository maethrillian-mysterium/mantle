import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../src/store/canonical.js';
import { detailsHash, entryHash, type AuditHashed } from '../src/store/audit.js';

describe('canonicalJson', () => {
  it('sorts keys, drops whitespace, keeps array order', () => {
    expect(canonicalJson({ b: 1, a: [3, 1, { d: null, c: true }] })).toBe('{"a":[3,1,{"c":true,"d":null}],"b":1}');
  });
  it('is independent of key insertion order', () => {
    expect(canonicalJson({ x: 1, y: 'z' })).toBe(canonicalJson({ y: 'z', x: 1 }));
  });
  it('uses ECMAScript number and string serialization (JCS)', () => {
    expect(canonicalJson([1e21, 0.1, -0, 'é\n"'])).toBe('[1e+21,0.1,0,"é\\n\\""]');
  });
  it('refuses values JSON would silently change', () => {
    for (const bad of [undefined, NaN, Infinity, () => 1, 1n, new Date(0), { a: undefined }, '\uD800']) {
      expect(() => canonicalJson(bad)).toThrow(TypeError);
    }
  });
  it('entry hash is SHA-256 over exactly the documented fields (golden vector)', () => {
    const h: AuditHashed = {
      seq: 1,
      prev_hash: '0'.repeat(64),
      ts: '2026-12-23T00:00:00.000Z',
      actor: 'user:abc',
      source: 'n8n:siem-v2-triage',
      action: 'decision.recorded',
      outcome: 'approved',
      details_hash: null,
      key_id: '0123456789abcdef',
    };
    const expected = sha256Hex(
      '{"action":"decision.recorded","actor":"user:abc","details_hash":null,"key_id":"0123456789abcdef","outcome":"approved",' +
        `"prev_hash":"${'0'.repeat(64)}","seq":1,"source":"n8n:siem-v2-triage","t":"audit_entry","ts":"2026-12-23T00:00:00.000Z","v":1}`,
    );
    // Pinned literal, so a change to the encoding cannot silently move both sides of the comparison.
    expect(expected).toBe('86ebed9b3185021f0dc0328bb14568aa22f79d71026a4ef24730f9f02a2d7f53');
    expect(entryHash(h)).toBe(expected);
    // Extra properties on the object are not hashed (only the documented fields are).
    expect(entryHash({ ...h, entry_hash: 'x', signature: 'y' } as AuditHashed)).toBe(expected);
  });
  it('RED-PROOF L2: details_hash is domain-tagged (golden vector)', () => {
    const d = { request_id: 'req_1', why: 'test' };
    const expected = sha256Hex('{"details":{"request_id":"req_1","why":"test"},"t":"details","v":1}');
    expect(detailsHash(d)).toBe(expected);
    expect(expected).toBe('94bb7d3ff264ac01c83efcebbb5397e3e36827a73aee3606bf5235bc0f4e543a');
    expect(detailsHash(d)).not.toBe(sha256Hex(canonicalJson(d)));
  });
});
