const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const config = require('../config.js');

test('database isolates accounts and requires revision checks for all writes', async () => {
  const db = new PGlite();
  const alice = '11111111-1111-4111-8111-111111111111';
  const bob = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$; grant usage on schema public, auth to authenticated, anon, service_role;");
    await db.query('insert into auth.users(id) values ($1), ($2)', [alice, bob]);
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261208092114_training_sync.sql'), 'utf8'));
    const record = { id: 'test-record', date: '2026-12-08', mode: 'A', exercises: [{ name: '懸垂', bodyweight: true, sets: [{ w: '', r: '8', recordedAt: '2026-12-08T08:00:00Z' }] }] };
    const save = async (key, payload, revision) => (await db.query('select public.save_training_item($1,$2::jsonb,$3) as result', [key, JSON.stringify(payload), revision])).rows[0].result;
    const asUser = async id => { await db.exec('reset role;'); await db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]); await db.exec('set role authenticated;'); };
    await asUser(alice);
    assert.equal((await save('record:test-record', record, 0)).ok, true);
    assert.equal((await save('menus', config.menus, 0)).ok, true);
    assert.equal((await db.query('select * from public.training_log_sets')).rows[0].reps, '8');
    await assert.rejects(db.query("update public.training_items set revision = 1"), /permission denied/);
    await assert.rejects(db.query("delete from public.training_items"), /permission denied/);
    await asUser(bob);
    assert.equal((await db.query('select * from public.training_items')).rows.length, 0);
    assert.equal((await db.query('select * from public.training_log_sets')).rows.length, 0);
    const own = await save('record:test-record', record, 0);
    assert.equal(own.item.user_id, bob);
    await asUser(alice);
    const updated = { ...record, exercises: [{ ...record.exercises[0], sets: [{ w: '', r: '9' }] }] };
    assert.equal((await save('record:test-record', updated, 1)).item.revision, 2);
    const conflict = await save('record:test-record', record, 1);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.item.payload.exercises[0].sets[0].r, '9');
    const deleted = (await db.query('select public.save_training_item($1, null, $2) as result', ['record:test-record', 2])).rows[0].result;
    assert.equal(deleted.item.deleted, true);
    assert.equal((await db.query('select * from public.training_log_sets')).rows.length, 0);
    for (const bad of [{}, { A: {}, B: {} }, { ...config.menus, A: { label: 'A', exercises: [['同名', 3], ['同名', 2]] } }]) await assert.rejects(save('menus', bad, 1), /Invalid training data/);
    for (const bad of [{ ...record, date: '2026-02-30' }, { ...record, id: 'other' }, { ...record, exercises: [{ name: 'x' }] }]) await assert.rejects(save('record:test-record', bad, 3), /Invalid training data/);
    await db.exec('reset role; set role anon;');
    await assert.rejects(db.query('select * from public.training_items'), /permission denied/);
    await assert.rejects(save('menus', config.menus, 0), /permission denied/);
    await db.exec('reset role;');
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
    await db.exec('set role authenticated;');
    await assert.rejects(save('menus', config.menus, 0), /Authentication required/);
  } finally { await db.close(); }
});
