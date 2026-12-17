const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const { parseMeasurements, createMeasurements } = require('../measurements.js');
const model = require('../model.js');

test('measurements accept partial, fullwidth and decimal input without treating blanks as zero', () => {
  const parse = (bodyWeight = '', bodyFat = '', bodyMuscle = '') => parseMeasurements({ bodyWeight, bodyFat, bodyMuscle });
  assert.deepEqual(parse('６５．０５'), { weight_kg: 65.05, body_fat_pct: null, muscle_kg: null });
  assert.deepEqual(parse('', '0', '49,2'), { weight_kg: null, body_fat_pct: 0, muscle_kg: 49.2 });
  for (const args of [[], ['0'], ['-1'], ['1e2'], ['x'], ['10.012'], ['70','101'], ['60','','61'], ['','','0']]) {
    assert.throws(() => parse(...args));
  }
});

test('measurements only allow the account owner in interactive sessions and check revisions', async () => {
  const db = new PGlite();
  const alice = '11111111-1111-4111-8111-111111111111';
  const bob = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth; create schema training_private;
      create table auth.users(id uuid primary key);
      insert into auth.users values ('${alice}'), ('${bob}');
      create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select current_setting('app.claims')::jsonb$$;
      grant usage on schema public,auth to authenticated,anon;`);
    await db.exec(fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261217044539_body_measurements.sql'), 'utf8'));
    const insert = "insert into public.body_measurements(measured_on,weight_kg) values ('2026-12-10',65.05) returning *";
    const select = 'select * from public.body_measurements';
    await db.exec('set role anon');
    await assert.rejects(db.query(select), /permission denied/);
    await db.exec(`reset role; set role authenticated; set app.uid='${alice}'; set app.claims='{}';`);
    const first = (await db.query(insert)).rows[0];
    assert.equal(first.user_id, alice);
    assert.equal(first.muscle_kg, null);
    await assert.rejects(db.query(insert), /duplicate/);
    await assert.rejects(db.query("update public.body_measurements set user_id=$1", [bob]), /permission denied/);
    for (const assignment of ['body_fat_pct=101','muscle_kg=66','weight_kg=null','weight_kg=1.001']) {
      await assert.rejects(db.query('update public.body_measurements set ' + assignment), /check constraint/);
    }
    const update = 'update public.body_measurements set body_fat_pct=17.8,muscle_kg=49.1 where revision=$1 returning *';
    const next = (await db.query(update,[first.revision])).rows[0];
    assert.notEqual(first.revision,next.revision);
    assert.equal((await db.query(update,[first.revision])).rows.length,0);
    await db.exec(`set app.uid='${bob}'`);
    assert.equal((await db.query(select)).rows.length,0);
    assert.equal((await db.query(update,[next.revision])).rows.length,0);
    assert.equal((await db.query(insert)).rows[0].user_id,bob);
    await db.exec(`set app.uid='${alice}'; set app.claims='{"client_id":"external"}'`);
    assert.equal((await db.query(select)).rows.length,0);
    await assert.rejects(db.query(insert), /row-level security/);
    assert.equal((await db.query('delete from public.body_measurements returning *')).rows.length,0);
    await db.exec("set app.claims='{}'");
    const remove = 'delete from public.body_measurements where revision=$1 returning *';
    assert.equal((await db.query(remove,[first.revision])).rows.length,0);
    assert.equal((await db.query(remove,[next.revision])).rows.length,1);
    assert.equal((await db.query(select)).rows.length,0);
  } finally { await db.close(); }
});

test('body tab creates, edits, handles stale changes, deletes and clears history on logout', async () => {
  const elements = new Map();
  function control() {
    return { children: [], hidden: false, disabled: false, value: '', textContent: '',
      setAttribute() {}, replaceChildren() { this.children = []; }, append(child) { this.children.push(child); } };
  }
  function element(id) {
    if (!elements.has(id)) elements.set(id, control());
    return elements.get(id);
  }
  global.document = { createElement: control };
  global.window = { scrollTo() {} };
  global.confirm = () => true;
  try {
    element('measurements').hidden = true;
    const app = createMeasurements({ element, model, displayDate: value => value, bindDateArrow(button, step, move) { button.onclick = () => move(step); } });
    const calls = [];
    let record;
    const request = async (owner, path, opts) => {
      assert.equal(owner, 'me');
      calls.push(opts.method || 'GET');
      if (!opts.method) return record ? [record] : [];
      assert.equal(opts.headers.Prefer, 'return=representation');
      if (opts.method !== 'POST' && !path.includes('revision=eq.' + record.revision)) return [];
      if (opts.method === 'DELETE') { const removed = record; record = null; return [removed]; }
      record = { ...record, ...JSON.parse(opts.body), revision: 'v' + calls.length };
      return [record];
    };
    app.setUser('me', request);
    await app.open();
    const submit = () => element('bodyForm').onsubmit({ preventDefault() {} });
    element('bodyPrev').onclick();
    const yesterday = element('bodyDate').value;
    element('bodyWeight').value = '62.35';
    element('bodyForm').oninput();
    await app.open();
    assert.deepEqual(calls, ['GET']);
    await submit();
    assert.equal(record.measured_on, yesterday);
    assert.equal(record.weight_kg, 62.35);
    element('bodyToday').onclick();
    assert.equal(element('bodyWeight').value, '');
    element('bodyList').children[0].onclick();
    assert.equal(element('bodyDate').value, yesterday);
    element('bodyFat').value = '19';
    element('bodyMuscle').value = '43.2';
    await submit();
    assert.deepEqual(calls, ['GET','POST','PATCH']);
    assert.equal(record.body_fat_pct, 19);
    assert.equal(record.muscle_kg, 43.2);
    record = { ...record, revision: 'other', weight_kg: 62 };
    await submit();
    assert.match(element('bodyStatus').textContent, /変わって/);
    await element('bodyReload').onclick();
    assert.equal(element('bodyWeight').value, '62');
    await element('bodyDelete').onclick();
    assert.equal(record, null);
    assert.equal(element('bodyList').children.length, 0);
    let resolve;
    app.setUser('second', () => new Promise(done => { resolve = done; }));
    const late = app.open();
    app.setUser(null);
    resolve([{ measured_on: yesterday, weight_kg: 61, revision: 'late' }]);
    await late;
    assert.equal(element('bodyPanel').hidden, true);
    assert.equal(element('bodyList').children.length, 0);
    assert.equal(element('bodyWeight').value, '');
  } finally {
    delete global.document;
    delete global.window;
    delete global.confirm;
  }
});
