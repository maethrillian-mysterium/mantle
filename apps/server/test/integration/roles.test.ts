import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAudit } from '../../src/store/audit.js';
import { createTestDb, noDb, type TestDb } from '../helpers/db.js';
import { tempSigner } from '../helpers/keys.js';

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

describe.skipIf(noDb)('database roles and append-only audit (T2.1, AC6.2)', () => {
  let db: TestDb;
  const { signer, cleanup } = tempSigner();
  beforeAll(async () => {
    db = await createTestDb();
    for (let i = 0; i < 3; i++) await appendAudit(db.app, signer, { actor: 'system', source: 'test', action: 'seed' });
  });
  afterAll(async () => {
    await db?.close();
    cleanup();
  });

  it('migrations created the tables, owned by the owner role, none by the app role', async () => {
    const r = await db.su.query<{ relname: string; owner: string }>(
      `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'mantle' AND c.relkind = 'r' ORDER BY 1`,
    );
    expect(r.rows.map((x) => x.relname)).toEqual(['audit', 'outbox', 'requests', 'verdicts']);
    expect(new Set(r.rows.map((x) => x.owner))).toEqual(new Set(['mantle_owner']));
  });

  it('RED-PROOF L1: trigger functions pin search_path', async () => {
    const r = await db.su.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT proname, proconfig FROM pg_proc WHERE pronamespace = 'mantle'::regnamespace ORDER BY 1`,
    );
    expect(r.rows.map((x) => x.proname)).toEqual(['audit_check_extends_head', 'audit_refuse_change']);
    for (const x of r.rows) expect(x.proconfig).toEqual(['search_path=pg_catalog, mantle']);
  });

  it('RED-PROOF L2: the database is UTF8 with C collation, created from template0', async () => {
    const r = await db.su.query(`SELECT pg_encoding_to_char(encoding) AS enc, datcollate, datctype FROM pg_database WHERE datname = current_database()`);
    expect(r.rows[0]).toEqual({ enc: 'UTF8', datcollate: 'C', datctype: 'C' });
  });

  it('the app role is not a superuser and owns nothing', async () => {
    const r = await db.su.query(`SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = 'mantle_app'`);
    expect(r.rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
    const owned = await db.su.query(`SELECT 1 FROM pg_class WHERE relowner = 'mantle_app'::regrole`);
    expect(owned.rowCount).toBe(0);
  });

  it('the app role holds exactly SELECT and INSERT on audit', async () => {
    const privs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
    const r = await db.su.query<{ p: string; has: boolean }>(
      `SELECT p, has_table_privilege('mantle_app', 'mantle.audit', p) AS has FROM unnest($1::text[]) p`,
      [privs],
    );
    expect(Object.fromEntries(r.rows.map((x) => [x.p, x.has]))).toEqual({
      SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false, REFERENCES: false, TRIGGER: false,
    });
  });

  it('RED-PROOF: the app role cannot UPDATE, DELETE or TRUNCATE audit rows (permission denied)', async () => {
    // The grant refuses before any trigger runs: the message is the privilege error, not the trigger's
    // (both use SQLSTATE 42501, so the code alone would not tell them apart).
    for (const sql of [`UPDATE mantle.audit SET outcome = 'approved' WHERE seq = 1`, 'DELETE FROM mantle.audit WHERE seq = 3', 'TRUNCATE mantle.audit']) {
      await expect(db.app.query(sql)).rejects.toMatchObject({ code: '42501', message: 'permission denied for table audit' });
    }
    expect((await db.app.query('SELECT count(*)::int AS n FROM mantle.audit')).rows[0]).toEqual({ n: 3 });
  });

  it('the app role cannot disable the triggers, alter or drop the table, or create objects', async () => {
    expect(await code(db.app.query('ALTER TABLE mantle.audit DISABLE TRIGGER USER'))).toBe('42501');
    expect(await code(db.app.query('DROP TABLE mantle.audit'))).toBe('42501');
    expect(await code(db.app.query('CREATE TABLE mantle.x (a int)'))).toBe('42501');
    expect(await code(db.app.query('CREATE TABLE public.x (a int)'))).toBe('42501');
  });

  it('RED-PROOF (defence in depth): the trigger refuses UPDATE, DELETE and TRUNCATE even for the owner role', async () => {
    for (const sql of [`UPDATE mantle.audit SET outcome = 'x' WHERE seq = 1`, 'DELETE FROM mantle.audit WHERE seq = 3', 'TRUNCATE mantle.audit']) {
      await expect(db.owner.query(sql)).rejects.toThrow(/append-only/);
    }
    // Control: the same UPDATE succeeds once the owner disables the trigger, so the refusal above is the trigger's.
    // (Constitution III.3: the owner can do this; checkpoints, not grants, detect it.)
    const c = await db.owner.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE mantle.audit DISABLE TRIGGER audit_no_update');
      expect(await code(c.query(`UPDATE mantle.audit SET outcome = 'x' WHERE seq = 1`))).toBe('ok');
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('a direct INSERT that does not extend the head (fork or gap) is refused for the app role', async () => {
    const row = (await db.app.query('SELECT * FROM mantle.audit WHERE seq = 3')).rows[0] as Record<string, unknown>;
    const ins = (seq: number, prev: string) =>
      db.app.query(
        `INSERT INTO mantle.audit (seq, prev_hash, ts, actor, source, action, key_id, entry_hash, signature)
         VALUES ($1, $2, now(), 'x', 'x', 'x', $3, $4, 'sig')`,
        [seq, prev, row['key_id'], 'f'.repeat(64)],
      );
    expect(await code(ins(4, '0'.repeat(64)))).toBe('23000'); // fork: wrong prev_hash
    expect(await code(ins(5, row['entry_hash'] as string))).toBe('23000'); // gap: skips seq 4
    expect(await code(ins(3, row['prev_hash'] as string))).not.toBe('ok'); // rewrite of an existing seq
  });

  it('the app role may insert and update requests/outbox/verdicts but never delete them', async () => {
    await db.app.query(
      `INSERT INTO mantle.requests (id, integration_id, spec_version, type, source_platform, workflow_id, title, severity, callback_url_enc)
       VALUES ('req_1', 'int_1', '1', 'approval.binary', 'n8n', 'wf', 't', 'high', '\\x00')`,
    );
    await db.app.query(`UPDATE mantle.requests SET status = 'approved' WHERE id = 'req_1'`);
    await db.app.query(`INSERT INTO mantle.outbox (request_id, webhook_id, payload) VALUES ('req_1', 'msg_1', '{}')`);
    await db.app.query(`INSERT INTO mantle.verdicts (request_id, agent_label) VALUES ('req_1', 'benign')`);
    for (const t of ['requests', 'outbox', 'verdicts']) {
      expect(await code(db.app.query(`DELETE FROM mantle.${t}`))).toBe('42501');
    }
  });
});
