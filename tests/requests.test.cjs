const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const vm = require('node:vm');

test('a failed submission keeps its retry key, and switching accounts clears pending results', async () => {
  const controls = new Map();
  function element(id) {
    if (!controls.has(id)) controls.set(id, {
      value: '', textContent: '', querySelectorAll: () => [], replaceChildren() {}, append() {},
    });
    return controls.get(id);
  }
  const context = { crypto };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../requests.js'), 'utf8'), context);
  const submissions = [];
  let finish;
  const request = async (user, route, options) => {
    assert.equal(route, 'rpc/feature_requests');
    const body = JSON.parse(options.body);
    submissions.push(body);
    if (submissions.length === 1) throw Error('timeout');
    return new Promise(resolve => { finish = resolve; });
  };
  const ui = context.createFeatureRequests({ element, request });
  ui.setUser('first');
  const submit = () => element('requestForm').onsubmit({ preventDefault() {} });
  element('requestBody').value = '表示順を変えたい';
  await submit();
  assert.equal(element('requestBody').value, '表示順を変えたい');
  const retry = submit();
  await submit();
  assert.equal(submissions.length, 2);
  assert.equal(submissions[0].p_submission, submissions[1].p_submission);
  ui.setUser('second');
  assert.equal(element('requestBody').value, '');
  element('requestBody').value = '別の要望';
  finish({ id: 42 });
  await retry;
  assert.equal(element('requestBody').value, '別の要望');
  assert.equal(element('requestMessage').textContent, '');
  assert.equal(submissions.length, 2);
});

test('feature requests are private, retryable, and reviewed only by the owner', async () => {
  const db = new PGlite();
  const owner = '11111111-1111-4111-8111-111111111111';
  const friend = '22222222-2222-4222-8222-222222222222';
  const member = '33333333-3333-4333-8333-333333333333';
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create schema training_private;
      grant usage on schema training_private to authenticated;
      create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz default now(),
        banned_until timestamptz, deleted_at timestamptz);
      create table auth.sessions(id uuid, user_id uuid, oauth_client_id uuid, not_after timestamptz);
      create table training_private.invite_roles(user_id uuid, role text);
      create function auth.jwt() returns jsonb language sql as $$select current_setting('test.claims')::jsonb$$;
      create function auth.uid() returns uuid language sql as $$select (auth.jwt()->>'sub')::uuid$$;
      insert into auth.users(id,email) values ('${owner}','owner@example.org'),
        ('${friend}','friend@example.org'), ('${member}','member@example.org');
      insert into auth.sessions(id,user_id) select id,id from auth.users;
      insert into training_private.invite_roles values ('${owner}','owner'), ('${friend}','inviter');
    `);
    const migrations = path.join(__dirname, '../supabase/migrations');
    const file = fs.readdirSync(migrations).find(name => name.endsWith('_feature_requests.sql'));
    await db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
    const login = (id, extra = {}) => db.query("select set_config('test.claims', $1, false)",
      [JSON.stringify({ sub: id, session_id: id, ...extra })]);
    const call = async (action, key = null, body = null, id = null, revision = null, status = null) =>
      (await db.query('select public.feature_requests($1,$2,$3,$4,$5,$6) as result',
        [action, key, body, id, revision, status])).rows[0].result;
    await db.exec('set role anon');
    await assert.rejects(call('list'), /permission denied/);
    await db.exec('reset role; set role authenticated');
    await login(member);
    await assert.rejects(db.query('select * from training_private.feature_requests'), /permission denied/);
    await assert.rejects(call('submit', member, ' 　\n'), /Invalid request/);
    await assert.rejects(call('submit', member, 'あ'.repeat(1001)), /Invalid request/);
    const item = await call('submit', member, '種目を並べ替えたい');
    assert.deepEqual(await call('submit', member, '種目を並べ替えたい'), item);
    assert.equal((await call('list')).items.length, 1);
    await login(friend);
    assert.deepEqual((await call('list')).items, []);
    await assert.rejects(call('review', null, null, item.id, 1, '採用'), /Owner required/);
    await call('submit', member, '違う利用者の提案');
    await login(owner, { client_id: friend });
    await assert.rejects(call('list'), /Interactive login/);
    await login(owner, { session_id: friend });
    await assert.rejects(call('submit', owner, 'test'), /Interactive login/);
    await login(owner);
    const inbox = await call('list');
    assert.equal(inbox.owner, true);
    assert.deepEqual(inbox.items.map(r => r.email), ['friend@example.org', 'member@example.org']);
    assert.equal(inbox.items[1].status, '未検討');
    assert.equal((await call('review', null, null, item.id, 1, '採用')).revision, 2);
    assert.equal((await call('review', null, null, item.id, 1, '保留')).conflict, true);
    await login(member);
    const mine = (await call('list')).items[0];
    assert.equal(mine.status, '採用');
    assert.equal(mine.email, null);
    for (let n = 0; n < 20; n++) await call('submit', crypto.randomUUID(), 'request ' + n);
    const page = await call('list');
    assert.equal(page.items.length, 20);
    assert.equal(page.more, true);
    assert.deepEqual((await call('list', null, null, page.items.at(-1).id)).items, [mine]);
  } finally {
    await db.close();
  }
});
