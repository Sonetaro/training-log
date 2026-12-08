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
