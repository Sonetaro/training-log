'use strict';

function chatCallback(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://chatgpt.com' && !url.username && !url.password && !url.hash &&
      /^\/(connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/.test(url.pathname);
  } catch { return false; }
}

function consent() {
  const el = id => document.getElementById(id);
  const message = text => { el('message').textContent = text; };
  const id = new URLSearchParams(location.search).get('authorization_id');
  const restart = () => message('接続を確認できません。自分のChatGPTから接続をやり直してください。');
  if (window.top !== window || !/^[a-zA-Z0-9_-]{16,160}$/.test(id || '')) return restart();
  // A separate in-memory session cannot merge records from the device into another account.
  const { auth } = supabase.createClient(TrainingCloudConfig.url, TrainingCloudConfig.publishableKey, {
    auth: { storageKey: 'training-consent', persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  let email, destination;
  el('login').hidden = false;
  el('login').onsubmit = async event => {
    event.preventDefault();
    if (el('send').disabled) return;
    el('send').disabled = true;
    el('email').readOnly = true;
    const address = el('email').value.trim();
    try {
      const { error } = await auth.signInWithOtp({ email: address, options: { shouldCreateUser: false } });
      if (error) throw error;
      email = address;
      el('verify').hidden = false;
      message('メールに届いた数字を入力してください。再送は1分後にできます。');
      el('code').focus();
      setTimeout(() => { el('send').disabled = false; }, 60000);
    } catch {
      message('送信できません。登録済みのアドレスを確認し、少し待って再試行してください。');
      el('email').readOnly = !!email;
      el('send').disabled = false;
    }
  };
  const finish = value => {
    if (!chatCallback(value) || new URL(value).pathname !== destination) return restart();
    location.replace(value);
  };
  el('verify').onsubmit = async event => {
    event.preventDefault();
    if (el('check').disabled || !email) return;
    el('check').disabled = true;
    try {
      const { data, error } = await auth.verifyOtp({ email, token: el('code').value.trim(), type: 'email' });
      if (error || !data.session) throw Error();
      el('code').value = '';
      el('login').hidden = el('verify').hidden = true;
      message('接続先を確認中…');
      const result = await auth.oauth.getAuthorizationDetails(id);
      const details = result.data;
      if (result.error || !details) return restart();
      if (details.redirect_url) {
        if (!chatCallback(details.redirect_url)) return restart();
        destination = new URL(details.redirect_url).pathname;
        return finish(details.redirect_url);
      }
      if (details.authorization_id !== id || !chatCallback(details.redirect_uri) || details.user.id !== data.session.user.id) return restart();
      destination = new URL(details.redirect_uri).pathname;
      el('account').textContent = data.session.user.email;
      el('scopes').textContent = '接続先は chatgpt.com です。認証時には次の権限も要求されます。' + (details.scope || '追加なし') + '（email はメールアドレス、profile はプロフィール情報）';
      el('permission').hidden = false;
      message('');
    } catch {
      if (el('verify').hidden) return restart();
      message('確認できません。最新のコードと通信状態を確認してください。');
      el('check').disabled = false;
    }
  };
  async function decide(allow) {
    if (!destination || el('permission').hidden) return;
    el('permission').hidden = true;
    try {
      const action = allow ? 'approveAuthorization' : 'denyAuthorization';
      const { data, error } = await auth.oauth[action](id, { skipBrowserRedirect: true });
      if (error) throw error;
      finish(data.redirect_url);
    } catch { restart(); }
  }
  el('allow').onclick = () => decide(true);
  el('deny').onclick = () => decide(false);
}
if (typeof module !== 'undefined') module.exports = { chatCallback, consent };
else consent();
