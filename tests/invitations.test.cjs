const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');

test('only a signed-in owner can delegate invites, and only an interactive inviter can reserve a send', async () => {
  const db = new PGlite();
  const owner = '11111111-1111-4111-8111-111111111111';
  const member = '22222222-2222-4222-8222-222222222222';
  const oauth = '33333333-3333-4333-8333-333333333333';
  try {
    await db.exec(`
      create schema training_private;
      create schema auth;
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz default now(),
        banned_until timestamptz, deleted_at timestamptz, is_sso_user boolean default false);
      create table auth.sessions(id uuid, user_id uuid, oauth_client_id uuid, not_after timestamptz);
      insert into auth.users(id,email) values ('${owner}','owner@example.org'), ('${member}','friend@example.org');
      insert into auth.sessions values ('${owner}','${owner}',null,null), ('${member}','${member}',null,null),
        ('${oauth}','${owner}','${oauth}',null);
    `);
    const migrations = path.join(__dirname, '../supabase/migrations');
    for (const filename of fs.readdirSync(migrations).sort()) {
      if (/_(friend_invitations|invite_storage_policies)\.sql$/.test(filename)) {
        await db.exec(fs.readFileSync(path.join(migrations, filename), 'utf8'));
      }
    }
    await db.query("insert into training_private.invite_roles values ($1,'owner')", [owner]);
    const action = async (user, verb, email = '', session = user) =>
      (await db.query('select public.invitation_action($1,$2,$3,$4) as data', [user, session, verb, email])).rows[0].data;
    for (const role of ['anon', 'authenticated']) {
      await db.exec('set role ' + role);
      await assert.rejects(action(owner, 'grant', 'friend@example.org'), /permission denied/);
      await db.exec('reset role');
    }
    await db.exec('set role service_role');
    assert.equal((await action(owner, 'status', '', oauth)).error, 'unauthorized');
    assert.equal((await action(owner, 'status', '', member)).error, 'unauthorized');
    assert.equal((await action(member, 'invite', 'new@example.org')).error, 'forbidden');
    assert.equal((await action(owner, 'grant', 'new@example.org')).error, 'invalid_target');
    assert.deepEqual((await action(owner, 'grant', 'FRIEND@example.org')).inviters, ['friend@example.org']);
    assert.deepEqual(await action(member, 'status'), { role: 'inviter' });
    assert.equal((await action(member, 'revoke', 'owner@example.org')).error, 'forbidden');
    assert.equal((await action(member, 'grant', 'friend@example.org')).error, 'forbidden');
    assert.equal((await action(member, 'invite', 'new@example.org')).status, 'reserved');
    assert.equal((await action(owner, 'invite', 'NEW@example.org')).error, 'limited');
    assert.equal((await action(member, 'invite', 'owner@example.org')).status, 'registered');
    for (let i = 0; i < 3; i++) {
      assert.equal((await action(member, 'invite', i + '@example.org')).status, 'reserved');
    }
    assert.equal((await action(member, 'invite', 'more@example.org')).error, 'limited');
    assert.deepEqual((await action(owner, 'revoke', 'friend@example.org')).inviters, []);
    assert.equal((await action(member, 'invite', 'new@example.org')).error, 'forbidden');
  } finally {
    await db.close();
  }
});

test('invite keeps the one-time code outside the chat prompt and matches the app help',()=>{
  const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
  const invite=read('supabase/templates/invite-user.html');
  const app=read('index.html');
  const help=app.slice(app.indexOf('<details id="connectionHelp">'),app.indexOf('<details id="fitbit"'));
  const setup=read('supabase/SETUP.md');
  const prompt=invite.match(/<div style="border:[^>]+>([\s\S]*?)<\/div>/)[1];
  assert.deepEqual(invite.match(/{{[^}]*}}/g),['{{ .Token }}']);
  assert.ok(invite.indexOf('{{ .Token }}')<invite.indexOf(prompt));
  assert.doesNotMatch(prompt,/\{\{|\?invite=|ConfirmationURL/);
  assert.match(invite,/href="https:\/\/sonetaro.github.io\/training-log\/\?invite=1"/);
  const endpoint=read('cloud-config.js').match(/https:\/\/[a-z0-9]+\.supabase\.co/)[0];
  assert.ok(prompt.includes(endpoint+'/functions/v1/training-log'));
  for (const text of [prompt,help,setup]) {
    for (const term of ['https://chatgpt.com/plugins','ユーザー定義の OAuth クライアント','コールバック URL','クライアント ID','none','openid','offline_access','OIDC','連携する','連携せずに記録をコピー'])
      assert.ok(text.includes(term),term);
  }
  for (const text of [invite,help,setup]) {
    for (const term of ['初期オフ','記録の追加を許可','承認','取り込み履歴'])
      assert.ok(text.includes(term),term);
    assert.doesNotMatch(text,/「ChatGPT連携」|「Fitbit連携」|send_my_workout_draft|下書き送信を許可/);
  }
  for(const term of ['登録・ログイン','ログインして同期','同期済み','「設定」→「連携」→「ChatGPT」'])
    assert.ok(invite.includes(term),term);
  assert.match(setup,/preview_my_workouts[\s\S]*add_my_workouts/);
});
