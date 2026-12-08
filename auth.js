'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const panel = byId('authPanel'), form = byId('authForm'), status = byId('authStatus');
  const protectedApp = byId('protectedApp');
  let activeUser = null, generation = 0, busy = false;
  const hideApp = () => {
    protectedApp.hidden = true;
    protectedApp.inert = true;
    const picker = byId('picker');
    if (picker.open) picker.close();
    panel.hidden = false;
  };
  const showLogin = message => {
    hideApp();
    status.textContent = message;
    form.hidden = false;
  };
  if (!window.supabase?.createClient) {
    status.textContent = '認証サービスを読み込めませんでした。通信を確認して再読み込みしてください。';
    return;
  }
  const client = window.supabase.createClient(
    'https://mmaecwtqowgjimrlfdte.supabase.co',
    'sb_publishable__rtPX1VHm2sEJTJ_lDjxRg_-Xlk4Qj0',
    { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }
  );

  async function verify(session, request) {
    if (request !== generation) return;
    if (!session) {
      if (activeUser) { hideApp(); location.reload(); return; }
      showLogin('ログインしてください。');
      return;
    }
    try {
      const { data, error } = await client.auth.getUser();
      if (request !== generation) return;
      if (error || !data.user || data.user.id !== session.user.id) {
        if (activeUser) { hideApp(); form.hidden = true; status.textContent = '認証を確認できません。再読み込みしてください。'; return; }
        showLogin('認証を確認できません。再度ログインしてください。');
        return;
      }
      if (activeUser && activeUser !== data.user.id) { hideApp(); location.reload(); return; }
      if (!activeUser) {
        window.startTrainingApp(data.user.id);
        activeUser = data.user.id;
      }
      form.reset();
      panel.hidden = true;
      protectedApp.inert = false;
      protectedApp.hidden = false;
    } catch {
      hideApp();
      form.hidden = Boolean(activeUser);
      status.textContent = '認証を確認できませんでした。通信を確認してください。';
    }
  }

  // Never await another auth call inside the auth state callback.
  client.auth.onAuthStateChange((_event, session) => {
    const request = ++generation;
    if (!session || (activeUser && session.user.id !== activeUser)) hideApp();
    setTimeout(() => { void verify(session, request); }, 0);
  });

  async function submit(signUp) {
    if (busy) return;
    if (!form.reportValidity()) return;
    busy = true;
    for (const b of form.querySelectorAll('button')) b.disabled = true;
    status.textContent = '処理中…';
    try {
      const credentials = { email: byId('authEmail').value.trim(), password: byId('authPassword').value };
      const result = signUp
        ? await client.auth.signUp({ ...credentials, options: { emailRedirectTo: location.origin + location.pathname } })
        : await client.auth.signInWithPassword(credentials);
      if (result.error) status.textContent = '認証に失敗しました。入力内容やメール確認状況を確認してください。';
      else if (signUp && !result.data.session) status.textContent = '登録確認メールをご確認ください。確認後にログインできます。';
      else status.textContent = 'ログイン状態を確認しています…';
    } catch {
      status.textContent = '通信に失敗しました。再試行してください。';
    } finally {
      byId('authPassword').value = '';
      busy = false;
      for (const b of form.querySelectorAll('button')) b.disabled = false;
    }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void submit(false); });
  byId('authSignUp').addEventListener('click', () => { void submit(true); });
  byId('authSignOut').addEventListener('click', async () => {
    hideApp();
    form.hidden = true;
    status.textContent = 'ログアウトしています…';
    try {
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error) { status.textContent = 'ログアウトを完了できませんでした。通信を確認して再読み込みしてください。'; return; }
      location.reload();
    } catch { status.textContent = 'ログアウトに失敗しました。再読み込みしてください。'; }
  });
  window.addEventListener('pageshow', event => { if (event.persisted) { hideApp(); location.reload(); } });
})();
