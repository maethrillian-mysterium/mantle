// pnpm --filter @mantle/server audit:verify -- [--key-set keys.json | --public-key /path/key.pub.pem ...] [--checkpoint-dir DIR] [--offbox DIR]
// Recomputes the chain, checks signatures and key validity ranges, and checks it against EVERY signed checkpoint
// and the checkpoint manifest (AC6.1, AC6.1a). --offbox: the off-box copy's manifest must be a prefix of the local one.
// Exit 0: intact. Exit 1: findings (printed as JSON). Exit 2: usage, configuration or connection error.
// Public keys: a --key-set file (with per-key seq ranges, docs/audit-chain.md); or every --public-key given
// (no ranges); without either, the public half of MANTLE_AUDIT_KEY_REF's key.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { type KeyRange, loadAuditSigner, parseKeySet, publicKeySet } from '../crypto/audit-key.js';
import { verifyAuditLog } from '../store/audit-verify.js';
import { poolFromEnv } from './common.js';

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let pool;
  let keys;
  let keyRanges: ReadonlyMap<string, KeyRange> | undefined;
  let checkpointDir: string | undefined;
  let offboxDir: string | undefined;
  try {
    const { values } = parseArgs({
      args: argv.filter((a) => a !== '--'),
      strict: true,
      options: { 'key-set': { type: 'string' }, 'public-key': { type: 'string', multiple: true }, 'checkpoint-dir': { type: 'string' }, offbox: { type: 'string' } },
    });
    if (values.offbox !== undefined && values.offbox.trim() === '') throw new Error('--offbox needs a directory (an empty value would skip the off-box check)');
    const files = values['public-key'] ?? [];
    if (values['key-set'] !== undefined && files.length > 0) throw new Error('give --key-set or --public-key, not both');
    if (values['key-set'] !== undefined) {
      const ks = parseKeySet(readFileSync(values['key-set'], 'utf8'));
      keys = ks.keys;
      keyRanges = ks.ranges;
    } else if (files.length > 0) keys = publicKeySet(files.map((f) => readFileSync(f, 'utf8')));
    else {
      const ref = process.env['MANTLE_AUDIT_KEY_REF']?.trim();
      if (!ref) throw new Error('give --public-key or set MANTLE_AUDIT_KEY_REF');
      keys = publicKeySet([loadAuditSigner(ref).publicKey]);
    }
    checkpointDir = values['checkpoint-dir'] ?? (process.env['MANTLE_AUDIT_CHECKPOINT_DIR']?.trim() || undefined);
    if (!checkpointDir) throw new Error('give --checkpoint-dir or set MANTLE_AUDIT_CHECKPOINT_DIR (truncation check needs it)');
    offboxDir = values.offbox;
    pool = poolFromEnv(process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  try {
    const r = await verifyAuditLog(pool, keys, { checkpointDir, ...(offboxDir !== undefined ? { offboxDir } : {}), ...(keyRanges ? { keyRanges } : {}) });
    process.stdout.write(
      `${JSON.stringify({ ok: r.ok, count: r.count, head: r.head, checkpoint_head_seq: r.checkpoint?.head_seq ?? null, checkpoints_checked: r.checkpointsChecked, findings: r.findings })}\n`,
    );
    return r.ok ? 0 : 1;
  } catch (e) {
    console.error(`audit:verify failed: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
