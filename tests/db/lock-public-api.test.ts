// Supabase's Data API (PostgREST) reaches every table in `public` as the `anon` and `authenticated` roles. migrate() turns on
// row-level security for every table and revokes those roles' grants, so the API reads and writes nothing (2026-12-08).
import { describe, it, expect, beforeAll } from 'vitest';
import { q, migrate, LOCK_PUBLIC_API, lockPublicApi } from '../../server/src/db.js';

beforeAll(async () => {
  await migrate();
  // the roles Supabase creates, with the broad grants it gives them by default
  for (const r of ['anon', 'authenticated']) await q(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN CREATE ROLE ${r} NOLOGIN; END IF; END $$`);
  await q(`GRANT USAGE ON SCHEMA public TO anon, authenticated`);
  await q(`GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated`);
  await q(`CREATE TABLE IF NOT EXISTS added_later (id serial PRIMARY KEY, secret text)`);   // a table a future change adds
  await q(`INSERT INTO kv (key, value) VALUES ('lock:probe', '"x"') ON CONFLICT (key) DO NOTHING`);
  await q(LOCK_PUBLIC_API);
});

const asRole = async (role: string, sql: string) => {
  await q('BEGIN');
  try { await q(`SET LOCAL ROLE ${role}`); await q(sql); return 'allowed'; }
  catch (e: any) { return e.code ?? e.message; }
  finally { await q('ROLLBACK'); }
};

describe('the public API is locked', () => {
  it('every table in public has row-level security, including one added later', async () => {
    const off = await q(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity`);
    expect(off).toEqual([]);
  });
  it('anon and authenticated keep no grant on any table', async () => {
    expect(await q(`SELECT DISTINCT table_name FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`)).toEqual([]);
  });
  it('anon can neither read nor write kv, tesla_accounts or a later table', async () => {
    for (const sql of [`SELECT * FROM kv`, `SELECT * FROM tesla_accounts`, `SELECT * FROM added_later`, `INSERT INTO kv (key, value) VALUES ('anon', '1')`])
      expect(await asRole('anon', sql), sql).toBe('42501');   // insufficient_privilege
    expect(await asRole('authenticated', `SELECT * FROM kv`)).toBe('42501');
  });
  it('the app’s own role still reads and writes', async () => {
    expect((await q(`SELECT value FROM kv WHERE key = 'lock:probe'`))[0]).toEqual({ value: 'x' });
  });
  it('is safe to run again', async () => {
    await expect(q(LOCK_PUBLIC_API)).resolves.toBeDefined();
  });
  it('writes nothing to the catalog once locked, so instances starting together cannot collide', async () => {
    // a catalog row's xmin changes whenever it is rewritten; two cold starts that both rewrote these rows failed with
    // "tuple concurrently updated" on 2026-12-08
    const xmins = () => q(`SELECT c.relname, c.xmin::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'S') ORDER BY 1`);
    const before = await xmins();
    await q(LOCK_PUBLIC_API);
    expect(await xmins()).toEqual(before);
  });
  it('still locks a sequence granted later, and lockPublicApi never throws', async () => {
    await q(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon`);
    await lockPublicApi();
    const left = await q(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
      WHERE n.nspname = 'public' AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'anon')`);
    expect(left).toEqual([]);
  });
});
