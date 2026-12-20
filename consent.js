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
  const client = supabase.createClient(TrainingCloudConfig.url, TrainingCloudConfig.publishableKey, {
    auth: { storageKey: 'training-consent', persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { auth } = client;
  const share = el('shareMeasurements'), allowButton = el('allow'), retry = el('retrySharing');
  let email, destination, clientId, previous;
  // Only use the client in the verified authorization details. An empty list
  // means a new connection. An unavailable list must never imply consent.
  async function setting(values = {}, route = 'measurement_sharing') {
    const { data, error } = await client.rpc(route, values);
    if (error || !Array.isArray(data)) throw Error();
    const matches = data.filter(entry => entry.client === clientId);
    const item = matches[0];
    if (matches.length > 1 || (item && (!item.consent || typeof item.enabled !== 'boolean'))) throw Error();
    return item;
  }
  function updateLabel() {
    allowButton.textContent = share.checked ? '体組成も含めて連携する' : '記録とメニューを連携する';
  }
  share.onchange = updateLabel;
  async function showPermission() {
    retry.hidden = true;
    message('共有設定を確認中…');
    try {
      previous = await setting();
      share.checked = previous?.enabled ?? true;
      updateLabel();
      allowButton.disabled = false;
      el('permission').hidden = false;
      message('');
    } catch {
      message('共有設定を確認できません。通信状態を確認して再試行してください。');
      retry.onclick = showPermission;
      retry.hidden = false;
    }
  }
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
      if (!details.client?.id) return restart();
      clientId = details.client.id;
      destination = new URL(details.redirect_uri).pathname;
      el('connectionName').textContent = (details.client.name || '接続') + '（ID末尾 ' + clientId.slice(-6) + '）';
      el('account').textContent = data.session.user.email;
      el('scopes').textContent = '接続先は chatgpt.com です。認証時には次の権限も要求されます。' + (details.scope || '追加なし') + '（email はメールアドレス、profile はプロフィール情報）';
      await showPermission();
    } catch {
      if (el('verify').hidden) return restart();
      message('確認できません。最新のコードと通信状態を確認してください。');
      el('check').disabled = false;
    }
  };
  // OAuth creates the consent first. Only then can the app grant access
  // to the menu and optional measurements. Retry this step without approving the OAuth request twice.
  async function completeSharing(url, enabled, consentId) {
    retry.hidden = true;
    message('共有設定を保存中…');
    try {
      const current = await setting();
      if (!current) throw Error();
      if (consentId && current.consent !== consentId) return restart();
      consentId = current.consent;
      if (current.enabled !== enabled) {
        const saved = await setting({ p_consent: current.consent, p_allow: enabled });
        if (saved?.consent !== current.consent || saved.enabled !== enabled) throw Error();
      }
      const menu = await setting({ p_consent: current.consent, p_allow: true }, 'menu_edit_access');
      if (menu?.consent !== current.consent || !menu.enabled) throw Error();
      finish(url);
    } catch {
      message('接続は許可されましたが、共有設定を確認できません。再試行するか、アプリの「設定」→「連携」→「ChatGPT」で状態を確認してください。');
      retry.onclick = () => completeSharing(url, enabled, consentId);
      retry.hidden = false;
    }
  }
  async function decide(allow) {
    if (!destination || el('permission').hidden || (allow && allowButton.disabled)) return;
    const enabled = share.checked;
    el('permission').hidden = true;
    try {
      if (allow) {
        // Do not overwrite a choice changed on another device during review.
        const latest = await setting();
        if (latest?.consent !== previous?.consent || latest?.enabled !== previous?.enabled) {
          await showPermission();
          if (!el('permission').hidden) message('共有設定が変わりました。もう一度確認してください。');
          return;
        }
      }
      const action = allow ? 'approveAuthorization' : 'denyAuthorization';
      const { data, error } = await auth.oauth[action](id, { skipBrowserRedirect: true });
      if (error || !chatCallback(data?.redirect_url)) return restart();
      const url = new URL(data.redirect_url);
      if (url.pathname !== destination) return restart();
      if (!allow || url.searchParams.has('error')) return finish(data.redirect_url);
      if (!url.searchParams.get('code')) return restart();
      await completeSharing(data.redirect_url, enabled);
    } catch { restart(); }
  }
  el('allow').onclick = () => decide(true);
  el('deny').onclick = () => decide(false);
}
if (typeof module !== 'undefined') module.exports = { chatCallback, consent };
else consent();
