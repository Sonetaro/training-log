const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cloud = require('../cloud.js');

test('dashboard invitation is verified by the actual SDK and removed from the URL; normal logins use PKCE', async () => {
  const origin = 'https://app.example.test/';
  assert.equal(cloud.authFlowForUrl(origin), 'pkce');
  assert.equal(cloud.authFlowForUrl(origin + '?code=one-time-code'), 'pkce');
  assert.equal(cloud.authFlowForUrl(origin + '#type=invite'), 'pkce');
  const user = { id: '11111111-1111-4111-8111-111111111111', aud: 'authenticated', email: 'test@example.invalid' };
  const issued = Math.floor(Date.now() / 1000);
  const jwt = [Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'), Buffer.from(JSON.stringify({ sub: user.id, iat: issued, exp: issued + 3600 })).toString('base64url'), 'test-signature'].join('.');
  const hash = new URLSearchParams({ type: 'invite', access_token: jwt, refresh_token: 'test-refresh', expires_in: '3600', expires_at: String(issued + 3600), token_type: 'bearer' });
  global.window = { location: new URL(origin + '#' + hash), addEventListener() {}, removeEventListener() {} };
  global.document = { visibilityState: 'hidden', addEventListener() {}, removeEventListener() {} };
  const sdkSource = fs.readFileSync(path.join(__dirname, '../vendor/supabase-2.120.0.js'), 'utf8');
  const { createClient } = new Function('window', 'document', sdkSource + '\nreturn supabase;')(window, document);
  let calls = 0;
  const client = createClient('https://test.supabase.co', 'sb_publishable_test', {
    auth: { flowType: cloud.authFlowForUrl(window.location.href), persistSession: false, autoRefreshToken: false, detectSessionInUrl: true },
    global: { fetch: async (url, options) => {
      calls++;
      assert.equal(String(url), 'https://test.supabase.co/auth/v1/user');
      assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ' + jwt);
      return new Response(JSON.stringify(user), { status: 200, headers: { 'Content-Type': 'application/json' } });
    } },
  });
  try {
    const { data, error } = await client.auth.getSession();
    assert.equal(error, null);
    assert.equal(data.session.user.id, user.id);
    assert.equal(calls, 1);
    assert.equal(window.location.hash, '');
  } finally {
    await client.auth.stopAutoRefresh();
    delete global.window;
    delete global.document;
  }
});

test('email code signs in without the sending browser verifier and survives reopening', async () => {
  const sdkSource = fs.readFileSync(path.join(__dirname, '../vendor/supabase-2.120.0.js'), 'utf8');
  const { createClient } = new Function(sdkSource + '\nreturn supabase;')();
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const user = { id: '11111111-1111-4111-8111-111111111111', email: 'test@example.invalid' };
  let requests = 0;
  const options = {
    auth: { flowType: 'pkce', persistSession: true, autoRefreshToken: false, detectSessionInUrl: false, storage, storageKey: 'otp-test' },
    global: { fetch: async (url, init) => {
      requests++;
      assert.equal(String(url), 'https://test.supabase.co/auth/v1/verify');
      const body = JSON.parse(init.body);
      assert.equal(body.type, 'email');
      assert.equal(body.email, user.email);
      assert.equal(body.code_verifier, undefined);
      if (body.token !== '12345678') return new Response(JSON.stringify({ code: 'otp_expired', error_code: 'otp_expired', msg: 'Token has expired or is invalid' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ access_token: 'test-access-token', refresh_token: 'test-refresh-token', token_type: 'bearer', expires_in: 3600, user }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    } },
  };
  const client = createClient('https://test.supabase.co', 'sb_publishable_test', options);
  const invalid = await client.auth.verifyOtp({ email: user.email, token: '00000000', type: 'email' });
  assert.equal(invalid.error.code, 'otp_expired');
  assert.equal((await client.auth.getSession()).data.session, null);
  const valid = await client.auth.verifyOtp({ email: user.email, token: '12345678', type: 'email' });
  assert.equal(valid.error, null);
  assert.equal(valid.data.session.user.id, user.id);
  const reopened = createClient('https://test.supabase.co', 'sb_publishable_test', options);
  assert.equal((await reopened.auth.getSession()).data.session.user.id, user.id);
  assert.equal(requests, 2);
  assert.ok([...values.values()].every(value => !value.includes('12345678')));
  await client.auth.stopAutoRefresh();
  await reopened.auth.stopAutoRefresh();
});

test('login form keeps failed codes editable, throttles sends, and hides code input only after authentication', async () => {
  const vm = require('node:vm');
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', hidden: false, textContent: '', disabled: false, focus() {}, reportValidity() { return true; } });
    return elements.get(id);
  };
  let sends = 0, verifies = 0;
  const auth = {
    onAuthStateChange() {},
    getSession: async () => ({ data: { session: null }, error: null }),
    signInWithOtp: async args => { sends++; assert.equal(args.options.shouldCreateUser, false); return { error: null }; },
    verifyOtp: async args => {
      verifies++;
      assert.equal(args.email, 'test@example.invalid');
      assert.equal(args.type, 'email');
      return args.token === '123456' ? { data: { session: { user: { id: 'user', email: args.email } } }, error: null } : { error: { code: 'otp_expired', status: 403 } };
    },
  };
  const context = { TrainingReview: require('../review.js'), module: { exports: {} }, URL, URLSearchParams, Date, document: { getElementById: element, addEventListener() {} }, window: { location: { href: 'https://app.example.test/' }, addEventListener() {} }, localStorage: { getItem() { return null; } }, navigator: { onLine: true }, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, supabase: { createClient: () => ({ auth }) }, TrainingSync: { blankMeta: () => ({}), Engine: class { constructor() { this.meta = {}; } bind(id) { this.userId = id; } } } };
  element('invitations').querySelectorAll = () => [];
  element('inviterList').replaceChildren = () => {};
  element('requestList').replaceChildren = () => {};
  element('requestList').querySelectorAll = () => [];
  element('settings').hidden = true;
  let opened = false;
  element('cloudDialog').showModal = () => { opened = true; };
  context.window.location.href += '?invite=1';
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../invites.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../requests.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../fitbit.js'), 'utf8'), context);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../cloud.js'), 'utf8'), context);
  const app = context.module.exports.create({ config: { url: 'https://test.supabase.co', publishableKey: 'sb_publishable_test' }, blocked: () => false });
  await app.start();
  const event = { preventDefault() {} };
  element('cloudEmail').value = 'test@example.invalid';
  assert.equal(opened, true);
  element('cloudCode').value = '00000000';
  await element('cloudCodeForm').onsubmit(event);
  assert.equal(verifies, 1);
  assert.equal(sends, 0);
  await element('cloudLoginForm').onsubmit(event);
  await element('cloudLoginForm').onsubmit(event);
  assert.equal(sends, 1);
  assert.equal(element('sendLogin').disabled, true);
  element('cloudCode').value = '000000';
  await element('cloudCodeForm').onsubmit(event);
  assert.equal(element('cloudCodeForm').hidden, false);
  assert.equal(element('verifyLogin').disabled, false);
  assert.match(element('cloudMessage').textContent, /有効期限/);
  element('cloudCode').value = '123456';
  await element('cloudCodeForm').onsubmit(event);
  assert.equal(verifies, 3);
  assert.equal(element('cloudCodeForm').hidden, true);
  assert.equal(element('cloudLoginForm').hidden, true);
  assert.equal(element('cloudCode').value, '');
  app.stop();
});
