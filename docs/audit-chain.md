# Audit chain, database roles and checkpoints (slice 2)

Implements AC6.1, AC6.1a, AC6.2, AC6.3 and AC6.4 of [spec 001](../specs/001-v0.1-approve-reject/spec.md). Code: `apps/server/src/store/`, `src/crypto/`, `src/workers/checkpoint-writer.ts`; schema: `apps/server/migrations/`.

## Roles

| Role | Can | Cannot |
|---|---|---|
| superuser (operator) | `bootstrapCluster()`: create the two roles and the database, once | is never used by the server |
| `mantle_owner` | own the database and schema `mantle`, run migrations | create roles or databases; it is not a superuser |
| `mantle_app` | `SELECT, INSERT` on `mantle.audit`; `SELECT, INSERT, UPDATE` on `requests`, `outbox`, `verdicts` | `UPDATE`, `DELETE`, `TRUNCATE` audit rows; delete anything; own, alter or create objects |

The server connects only as `mantle_app`, from the connection string in the file named by `MANTLE_DATABASE_URL_REF`. With a store configured, `MANTLE_AUDIT_CHECKPOINT_DIR` and `MANTLE_DB_DATA_DIR` are both required (config refuses to load otherwise), so key, connection-string and checkpoint locations can be refused inside the database volume. `bootstrapCluster()` creates the database `ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`, and at startup the server refuses (exits) if the database it connects to is not UTF8 (`SHOW server_encoding`), since hashes are over UTF-8 text. The trigger functions run with `SET search_path = pg_catalog, mantle` and schema-qualify every name. Triggers on `mantle.audit` refuse `UPDATE`, `DELETE` and `TRUNCATE` for every role (defence in depth), and a `BEFORE INSERT` trigger refuses any row that does not extend the head (`seq = head + 1`, `prev_hash = head.entry_hash`), so even a writer that skips the advisory lock cannot fork or gap the chain. The owner can still disable triggers (constitution III.3); checkpoints, below, are what detect a rewrite or removal, and only of rows at or below a checkpointed head.

## Entry hash and signature

`entry_hash = SHA-256(canonical_json({v: 1, t: "audit_entry", seq, prev_hash, ts, actor, source, action, outcome, details_hash, key_id}))`, hex. `v` and `t` are not stored; the verifier supplies them, so a future format is a new `v`.

Canonical JSON (`src/store/canonical.ts`): the RFC 8785 (JCS) rules for this subset: object keys sorted by UTF-16 code unit, no whitespace, strings and numbers serialized as ECMAScript `JSON.stringify` does, encoded as UTF-8. `undefined`, NaN, Infinity, BigInt, non-plain objects and lone surrogates are refused rather than silently changed. `ts` is ISO 8601 UTC with milliseconds (`2026-12-23T18:00:00.000Z`); `prev_hash` of the first entry is 64 zeros; `outcome` and `details_hash` may be `null`. Golden vectors (entry and details) are in `test/canonical.test.ts`.

`signature = base64(Ed25519(key, "mantle.audit.entry.v1\n" || entry_hash_bytes))`. Checkpoints sign `"mantle.audit.checkpoint.v1\n" || SHA-256(canonical_json({v: 1, t: "checkpoint", head_seq, head_hash, count, ts, key_id}))` and manifest lines `"mantle.audit.manifest.v1\n" || SHA-256(canonical_json({v: 1, t: "manifest_entry", n, prev, file, file_sha256, head_seq, head_hash, count, ts, key_id}))`, so a signature for one can never pass as another.

Every stored column except `entry_hash` and `signature` is inside the hash. Details (why, session, request id) are stored only as `details_hash = SHA-256(canonical_json({v: 1, t: "details", details}))`; the preimage lives with the record it describes. Plaintext columns refuse URLs, and details refuse secret-bearing keys (`*_url`, `token`, `secret`, `api_key`, ...), because a hash of a secret is an offline oracle for it.

Appends run in a transaction under `pg_advisory_xact_lock`, read the head, hash, sign and insert. `appendAuditInTx()` lets a lifecycle change and its audit entry commit together.

## Signing key (AC6.3)

`MANTLE_AUDIT_KEY_REF=file:/run/secrets/mantle_audit_key`: a PKCS#8 PEM Ed25519 private key. The loader refuses another scheme, a non-regular file, a file (after resolving symlinks) inside `MANTLE_DB_DATA_DIR`, and a file with any world permission bit or group-write. The private key sits in a private field; `JSON.stringify` and `util.inspect` show only `keyId`. `key_id` = first 16 hex of SHA-256 over the public key's SPKI DER. Generate one with `openssl genpkey -algorithm ed25519 -out key.pem && chmod 0400 key.pem`; publish its public half (`openssl pkey -in key.pem -pubout`) to wherever you verify. Rotation: note the last seq signed by the old key, start signing with the new key, and add both to the verifier's key-set file with their ranges (below). The checkpoint writer trusts only manifest lines signed by its own current key (Continuity, below), so on rotation move the old checkpoint directory aside (keep it, and its off-box copy, and verify it with the old key set) and start the new key on an empty directory. `--public-key` (may repeat) still works but checks no ranges.

The secret file is resolved once (symlinks followed), checked against `MANTLE_DB_DATA_DIR`, opened with `O_NOFOLLOW`, and its type, mode and owner (the server's uid or root) are checked with `fstat` on that descriptor before the value is read from it.

### Verifier key set (`--key-set`)

```json
{
  "version": 1,
  "keys": [
    { "key_id": "0123456789abcdef", "public_key": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n", "from_seq": 1, "to_seq": 41230 },
    { "key_id": "fedcba9876543210", "public_key": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n", "from_seq": 41231 }
  ]
}
```

`from_seq` is inclusive; `to_seq` is inclusive, or omitted/`null` for the current key. `key_id` must match `public_key` (SPKI PEM, Ed25519); duplicates and unknown fields are refused. A row signed by a listed key outside its range is `key_out_of_range`; this is what makes a retired (or stolen-after-retirement) key useless for new rows. The same ranges apply to checkpoint files and manifest lines by their `head_seq`: a key may attest heads from `from_seq - 1` (the head it takes over at; 0 for the first key) to `to_seq`. A checkpoint or manifest line outside that is `key_out_of_range`, and that checkpoint is not used for the truncation checks.

## Checkpoints (AC6.1a)

At startup, hourly and on shutdown the server writes `{head_seq, head_hash, count, ts, key_id, signature}` as JSON to `MANTLE_AUDIT_CHECKPOINT_DIR`: temp file, fsync, hard link to the final name (never overwrites), unlink the temp file (also on every error path), fsync the directory. The directory is refused if it is inside `MANTLE_DB_DATA_DIR`, group- or world-writable, or not owned by the server's uid.

**Lock.** Each write holds `.writer.lock` in the directory, created with `O_EXCL` and holding `{pid, host}`; a second writer (another process, or an overlapping write in the same one) gets `CheckpointLockError` and signs nothing. A lock naming this host and a pid that is no longer running (or this process's own pid, left by an earlier incarnation such as pid 1 in a restarted container) is taken over; any other lock, including an empty or unreadable one, is left for the operator: make sure no writer runs, then remove it.

**Manifest check (N1).** Before trusting the manifest, the writer checks every line: it parses, `n` counts from 1, `prev` links to the line before, and the signature verifies under the writer's own key. The file must end in a newline, and the last line's checkpoint file must exist with the listed sha256. Any failure is a `ManifestError` (a forged or edited line, a line from another key, a missing or replaced file) and nothing is signed.

**Continuity.** Before signing, the writer takes the previous checkpoint from the manifest's last line and, in the same snapshot as the head, reads the row at the previous `head_seq`. It refuses (`CheckpointContinuityError`, nothing signed, error logged) if that row is missing or has a different `entry_hash`, or if the head or count went down. So an owner-role attacker who deletes or rewrites checkpointed rows and regrows the chain cannot get a fresh checkpoint over it. It also refuses to extend a malformed or broken manifest, or a directory with checkpoint files but no manifest (`ManifestError`).

**Manifest.** `MANIFEST.jsonl` gets one signed line per checkpoint: `{n, prev, file, file_sha256, head_seq, head_hash, count, ts, key_id, signature}`, with `n` counting from 1 and `prev` the hash of the line before (64 zeros for the first). The verifier reports a listed file that is missing or whose sha256 differs, and a checkpoint file not listed, as `manifest_mismatch`, and a line that does not parse, is out of order, does not link or is badly signed as `manifest_invalid`. A crash between the file and the manifest append leaves one unlisted file: check it, then remove it. Checkpoints are ordered by manifest line `n` where both are listed (so a clock step back is not a regression), by `ts` otherwise.

**Partial manifest line.** A crash mid-append, or a truncation, leaves the manifest without its final newline. The writer refuses it (`ManifestPartialLineError`, health `audit_tamper_suspected`), logs `event: "audit_manifest_partial_line"` with this procedure, and the verifier reports `manifest_invalid`. Recovery: stop the server; compare `MANIFEST.jsonl` with the off-box copy: every complete local line must equal the off-box line with the same number, and the partial tail must be no longer than the next off-box line (a prefix of it, if off-box has it). Only then keep a copy of the file as evidence, truncate the partial tail (`truncate -s <bytes up to the last newline>`), and restart. Otherwise treat it as tampering (see the operator response under Limits).

**Health.** A failed write is logged at error level through the server's structured logger. When the writer refuses because the chain or the manifest does not check out (`CheckpointContinuityError`, any `ManifestError`), it logs `event: "audit_tamper_suspected"` at error and `GET /healthz` answers `503 {"status":"degraded","reason":"audit_tamper_suspected"}` at once and until restart. Otherwise it answers `503 {"status":"degraded","reason":"audit_checkpoint_stale"}` when the startup write failed (until a write succeeds), after 3 consecutive failed writes, or when the last success is older than twice the interval (2 hours by default); else `200 {"status":"ok"}`. The body never carries paths or error text. A failed startup write does not stop the server: it starts degraded (no crash loop) and keeps refusing to sign.

`/healthz` is for **readiness and alerting**: alert on non-200, and do not use it as a liveness probe: restarting cannot clear a tamper refusal, it only repeats it and buries the signal. `GET /livez` answers `200 {"status":"ok"}` whenever the process is up; point liveness probes there.

**Anchor (N2).** Every successful write logs one line at info: `{"event":"audit_checkpoint","head_seq":…,"head_hash":"…","count":…,"manifest_line_hash":"…","key_id":"…"}` (`manifest_line_hash` is the hash the next line's `prev` must carry). Ship the server log to a sink the database host cannot rewrite. That log line plus the off-box copy below are the external anchor of the head: compare the last anchored `head_seq`/`manifest_line_hash` with `audit:verify` output.

**Off-box shipping is an operator step.** Whoever controls the host can delete the newest checkpoint files together with the manifest's tail, and nothing local can detect that. Copy the directory to a host the database host cannot write to, at least as often as checkpoints are written. Checkpoint files never change, so copy them with `--ignore-existing`; `MANIFEST.jsonl` grows, so it must be copied *without* it (with it, the copy keeps the first manifest forever and always shows `manifest_mismatch`), and the receiving side keeps dated snapshots and refuses a manifest that does not extend the one it has. For example, from the *backup* host (pull, so the Mantle host holds no credentials for it):

```sh
#!/bin/sh
# /usr/local/bin/pull-mantle-checkpoints, run hourly from cron on backup.example (e.g. 15 * * * *).
set -eu
SRC=mantle-host:/var/lib/mantle/checkpoints
DST=/srv/mantle-checkpoints
mkdir -p "$DST/manifests"
# -rt, never -a: -a copies symlinks, and the source host is the one being protected against.
rsync -rt "$SRC/MANIFEST.jsonl" "$DST/.MANIFEST.incoming"
[ -f "$DST/.MANIFEST.incoming" ] && [ ! -L "$DST/.MANIFEST.incoming" ] || { echo "mantle manifest missing or a symlink: refusing" >&2; exit 1; }
# The new manifest must extend the old one byte for byte; otherwise keep the old one and alert.
# Checked BEFORE any file named in it is fetched.
if [ -f "$DST/MANIFEST.jsonl" ] && ! cmp -s -n "$(stat -c %s "$DST/MANIFEST.jsonl")" "$DST/MANIFEST.jsonl" "$DST/.MANIFEST.incoming"; then
  echo "mantle manifest does not extend the off-box copy: possible rollback" >&2; exit 1
fi
# Only the files the manifest lists, and only names of the exact checkpoint form: the manifest comes from the
# host being protected against, so a name with a slash or ".." must never reach rsync.
grep -o '"file":"[^"]*"' "$DST/.MANIFEST.incoming" | cut -d'"' -f4 > "$DST/.files"
if grep -qvE '^checkpoint-[0-9]{20}-[0-9TZ-]+\.json$' "$DST/.files"; then
  echo "mantle manifest lists an unexpected file name: refusing" >&2; exit 1
fi
rsync -rt --ignore-existing --files-from="$DST/.files" "$SRC/" "$DST/"
cp "$DST/.MANIFEST.incoming" "$DST/manifests/MANIFEST-$(date -u +%Y%m%dT%H%M%SZ).jsonl"
mv "$DST/.MANIFEST.incoming" "$DST/MANIFEST.jsonl"
```

Never delete on the receiving side. Alternatively push into a restic repository whose credentials are append-only (`rest-server --append-only`): `restic -r rest:https://backup.example/mantle backup /var/lib/mantle/checkpoints`; every snapshot then keeps that hour's manifest. Verify with both copies: `--checkpoint-dir /var/lib/mantle/checkpoints --offbox /srv/mantle-checkpoints`. The off-box manifest's lines must be an exact prefix of the local manifest (local may be ahead by the lines written since the last pull); a local manifest that is shorter or differs is `manifest_rollback`, a checkpoint file that differs between the two is `manifest_mismatch`, and the off-box checkpoints are checked against the chain too, so rows removed under a rolled-back local directory still show up as `truncated` or `checkpoint_mismatch`.

## Verify and query

```
pnpm --filter @mantle/server build
pnpm --filter @mantle/server audit:verify -- --key-set /etc/mantle/audit-keys.json --checkpoint-dir /var/lib/mantle/checkpoints --offbox /srv/mantle-checkpoints
pnpm --filter @mantle/server audit:query -- --actor user:<sub> --source n8n:siem-v2-triage --outcome rejected --from 2026-12-01 --to 2027-01-01
```

The verifier reports `seq_gap`, `prev_hash_mismatch`, `hash_mismatch` (modified), `bad_signature`, `unknown_key`, `key_out_of_range`; against **every** validly signed checkpoint (not only the latest): `truncated` (the chain is shorter than a checkpoint records), `checkpoint_mismatch` (the row at a checkpoint's `head_seq` is missing or different) and `checkpoint_regression` (in manifest order, else `ts` order, a checkpoint records a lower `head_seq` or `count` than an earlier one); and `no_checkpoint`, `invalid_checkpoint`, `manifest_invalid`, `manifest_mismatch`, `manifest_rollback` (with `--offbox`). Exit 0 intact, 1 findings, 2 usage.

Limits, stated honestly:

- Rows appended after the newest checkpoint and removed before the next one are never detectable by checkpoints: no checkpoint ever records them, and the next checkpoint signs the shortened chain. Only an external record of those events (source systems, the log sink) can show them. The exposure is up to one interval (default an hour).
- **What anchors the head.** The `audit_checkpoint` log line in an external sink plus the off-box copy of the directory. Without either, an attacker who holds the database owner role *and* can write the checkpoint directory can remove tail rows together with the newest checkpoints and manifest lines (or restart the manifest from empty), and nothing on the host can show it.
- **Detection, not prevention.** A compromised app role (or anyone holding the signing key) can append well-formed, validly signed rows; the triggers and grants accept them. The verifier cannot tell a forged event from a real one. What it does flag: rows signed by an unknown key (`unknown_key`), by a key outside its range (`key_out_of_range`), with a bad signature, or any attempt to remove or rewrite checkpointed rows. Operator response to a finding or a suspected app compromise: stop the server; keep the database and the off-box checkpoint copy as evidence (do not "repair" rows); run `audit:verify` against the off-box copy and note the first bad seq; rotate the signing key and the `mantle_app` password, close the old key's range in the key set at the last seq you trust; reconcile events after that seq against the source systems (n8n executions, callbacks) before relying on them.
- Full host compromise (key plus checkpoint directory plus its off-box copy) defeats it.

`GET /v1/admin/audit` takes the same filters (`actor`, `source`, `action`, `outcome`, `from`, `to`, `after_seq`, `limit`). It is `auth: session` plus an admin role check, so it answers 401 until sessions land in slice 4.

## Integration tests

`apps/server/test/helpers/pg-server.ts` starts a throwaway PostgreSQL 16 once per run: `MANTLE_TEST_DATABASE_URL` (an existing superuser URL), else Docker (`postgres:16-alpine` pinned by digest, tmpfs, 127.0.0.1), else local binaries (`MANTLE_PG_BIN`, default `/usr/lib/postgresql/16/bin`; run as the `postgres` user when root). Force one with `MANTLE_TEST_PG=url|docker|local`. Docker containers carry the label `mantle-test=1` and `mantle-test.started=<epoch ms>`; each run first removes labelled containers older than two hours (left by a killed run), leaving fresh ones from concurrent runs alone. Each test file gets its own migrated database. If no server starts, the run fails; only outside CI with `MANTLE_ALLOW_SKIP_DB=1` are the database tests skipped, with a loud warning.
