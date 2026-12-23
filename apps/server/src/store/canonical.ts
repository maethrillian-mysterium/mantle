import { createHash } from 'node:crypto';

/**
 * Canonical JSON (the RFC 8785 / JCS rules for the JSON subset Mantle hashes):
 *  - objects: keys sorted by UTF-16 code unit order (JavaScript's default sort), no duplicate keys;
 *  - no insignificant whitespace;
 *  - strings: JSON.stringify escaping (ECMAScript), which is what JCS specifies;
 *  - numbers: finite only, ECMAScript Number-to-string (JSON.stringify); -0 encodes as 0;
 *  - true, false, null; arrays keep their order;
 *  - undefined, functions, symbols, bigint, NaN and Infinity are refused (never silently dropped).
 * The result is encoded as UTF-8 before hashing. Lone surrogates are refused so the UTF-8 bytes are unambiguous.
 */
export function canonicalJson(value: unknown): string {
  return enc(value, 0);
}

export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(canonicalJson(value), 'utf8');
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function enc(v: unknown, depth: number): string {
  if (depth > 64) throw new TypeError('canonicalJson: nesting too deep');
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(v);
    case 'string':
      if (LONE_SURROGATE.test(v)) throw new TypeError('canonicalJson: lone surrogate in string');
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return `[${v.map((x) => enc(x, depth + 1)).join(',')}]`;
      const proto = Object.getPrototypeOf(v) as unknown;
      if (proto !== Object.prototype && proto !== null) throw new TypeError('canonicalJson: only plain objects');
      const keys = Object.keys(v).sort();
      return `{${keys
        .map((k) => {
          if (LONE_SURROGATE.test(k)) throw new TypeError('canonicalJson: lone surrogate in key');
          return `${JSON.stringify(k)}:${enc((v as Record<string, unknown>)[k], depth + 1)}`;
        })
        .join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  }
}
