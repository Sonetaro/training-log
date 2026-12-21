'use strict';

const TrainingCloud = (() => {
  const metaKey = 'ab-training-cloud-v1';
  const recoveryKey = 'ab-training-cloud-recovery-v1';
  // Keep existing invitation/link callbacks working alongside code entry.
  const authFlowForUrl = url => {
    const hash = new URLSearchParams(new URL(url).hash.slice(1));
    return hash.get('type') === 'invite' && hash.has('access_token') && hash.has('refresh_token') ? 'implicit' : 'pkce';
  };
  const element = id => document.getElementById(id);
  const messages = { syncing: '同期中', pending: '同期待ち', editing: '編集中', synced: '同期済み', conflict: '同期内容の確認', error: '同期を再試行' };
  const configured = config => {
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(config.url) || typeof config.publishableKey !== 'string') return false;
    if (config.publishableKey.startsWith('sb_publishable_')) return true;
    try {
      const payload = config.publishableKey.split('.')[1];
      return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).role === 'anon';
    } catch { return false; }
  };
  const loadLibrary = () => new Promise((resolve, reject) => {
    if (globalThis.supabase?.createClient) { resolve(globalThis.supabase); return; }
    const script = document.createElement('script');
    script.src = 'vendor/supabase-2.120.0.js';
    script.onload = () => globalThis.supabase?.createClient ? resolve(globalThis.supabase) : reject(Error('ログイン機能を読み込めませんでした。'));
    script.onerror = () => { script.remove(); reject(Error('ログイン機能を読み込めませんでした。')); };
    document.head.append(script);
  });
  const timeoutFetch = (input, init = {}) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    init.signal?.addEventListener('abort', abort, { once: true });
    if (init.signal?.aborted) controller.abort();
    const timer = setTimeout(abort, 15000);
    return fetch(input, { ...init, signal: controller.signal }).finally(() => { clearTimeout(timer); init.signal?.removeEventListener('abort', abort); });
  };

  // Revisions include deletions. A timestamp watermark could skip writes that
  // commit out of order, so compare the compact key list on every refresh.
  async function listChanges(request, userId, base, checkRow) {
    const fields = 'user_id,item_key,payload,deleted,revision,updated_at';
    const failed = () => Error('同期結果を確認できません。');
    async function fetchRows(select, filter, limit) {
      const query = new URLSearchParams({
        select, user_id: 'eq.' + userId, item_key: filter, order: 'item_key.asc', limit: String(limit),
      });
      const data = await request(userId, 'training_items?' + query, { cache: 'no-store' });
      if (!Array.isArray(data)) throw failed();
      return data;
    }
    async function scan(select) {
      const rows = [];
      let cursor = '';
      while (true) {
        const page = await fetchRows(select, 'gt.' + cursor, 500);
        for (const row of page) {
          if (typeof row?.item_key !== 'string' || !row.item_key ||
              !Number.isSafeInteger(row.revision) || row.revision < 1) throw failed();
          rows.push(row);
        }
        if (page.length < 500) return rows;
        if (page.at(-1).item_key === cursor) throw failed();
        cursor = page.at(-1).item_key;
      }
    }
    const full = async () => (await scan(fields)).map(row => checkRow(row, userId));
    if (!Object.keys(base).length) return full();
    const changed = [];
    for (const row of await scan('item_key,revision')) {
      const previous = base[row.item_key];
      if (previous?.revision === row.revision) continue;
      if (previous && previous.revision > row.revision) throw failed();
      // Only interpolate app-generated keys. Older free-form IDs use the full path.
      if (!/^(menus|record:[a-zA-Z0-9:_-]{1,80})$/.test(row.item_key)) return full();
      changed.push(row);
    }
    const result = [];
    for (let i = 0; i < changed.length; i += 40) {
      const batch = changed.slice(i, i + 40);
      const expected = new Map(batch.map(row => [row.item_key, row.revision]));
      const filter = 'in.(' + batch.map(row => '"' + row.item_key + '"').join(',') + ')';
      for (const row of await fetchRows(fields, filter, batch.length)) {
        checkRow(row, userId);
        if (!expected.has(row.item_key) || row.revision < expected.get(row.item_key)) throw failed();
        expected.delete(row.item_key);
        result.push(row);
      }
      if (expected.size) throw failed();
    }
    return result;
  }

  function create({ config, model, read, apply, applyBatch, canApply, blocked, measurements, imports, transfer }) {
    let client, engine, session, retryTimer, pullTimer, initialized = false, stopped = false, lastError = '', starting;
    let syncStatus;
    let authBusy = false, sendAvailableAt = 0, codeTimer;
    const updateAuthButtons = () => {
      const seconds = Math.max(0, Math.ceil((sendAvailableAt - Date.now()) / 1000));
      element('sendLogin').disabled = authBusy || seconds > 0;
      element('sendLogin').textContent = seconds > 0 ? '再送まで ' + seconds + '秒' : 'コードを送る';
      element('verifyLogin').disabled = authBusy;
      element('cloudEmail').readOnly = authBusy;
      if (!seconds) { clearInterval(codeTimer); codeTimer = null; }
    };
    const waitToResend = () => {
      sendAvailableAt = Date.now() + 60000;
      clearInterval(codeTimer);
      codeTimer = setInterval(updateAuthButtons, 1000);
      updateAuthButtons();
    };
    const setStatus = (status, error) => {
      syncStatus = status;
      element('cloudAction').textContent = messages[status] || status;
      if (status === 'synced') imports?.refresh(engine?.meta.base);
      if (['syncing', 'synced', 'conflict'].includes(status)) lastError = '';
      if (error) lastError = 'クラウドへ接続できません。端末の記録を残して再試行します。';
      element('cloudMessage').textContent = lastError || (status === 'synced' ? '' : messages[status] || status);
      if (status === 'error') schedule(15000);
      if (status === 'pending') schedule(800);
      renderConflict();
    };
    const checkRow = (row, userId) => {
      if (!row || row.user_id !== userId || !Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.deleted !== 'boolean' || (row.deleted ? row.payload !== null : !TrainingSync.validPayload(row.item_key, row.payload, model))) throw Error('同期データの形式を確認できません。');
      return row;
    };
    async function authenticatedFetch(userId, path, options) {
      const { data, error } = await client.auth.getSession();
      if (error || !data.session || data.session.user.id !== userId || !session || session.user.id !== userId || stopped || blocked()) throw Error('ログインを確認してください。');
      return timeoutFetch(config.url + path, {
        ...options,
        headers: { ...options?.headers, apikey: config.publishableKey, Authorization: 'Bearer ' + data.session.access_token, 'Content-Type': 'application/json' },
      });
    }
    async function request(userId, path, options = {}) {
      const response = await authenticatedFetch(userId, '/rest/v1/' + path, options);
      if (!response.ok) throw Object.assign(Error('Cloud request failed: ' + response.status), { status: response.status });
      return response.json();
    }
    const requests = createFeatureRequests({ element, request });
    const invitations = createInvitations({
      element,
      async request(body) {
        const response = await authenticatedFetch(session?.user.id, '/functions/v1/friend-invites', {
          method: 'POST', body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok && !result.error) throw Error('Invitation request failed');
        return result;
      },
    });
    const fitbitRequest = async (owner,body) => {
      const response=await authenticatedFetch(owner,'/functions/v1/fitbit',{
        method:'POST',body:JSON.stringify(body),cache:'no-store',
      });
      const result=await response.json();
      if (!response.ok || result.error) throw Error(result.error || 'unavailable');
      return result;
    };
    const fitbit = TrainingFitbit.create(element, fitbitRequest, () => review.refresh());
    function showInvites() {
      if (!session || stopped || blocked()) return;
      void fitbit.load(session.user.id);
      void review.refresh();
      return invitations.refresh();
    }
    const review = TrainingReview.create({
      element, model, config, request,
      owner: () => stopped || blocked() ? null : session?.user.id,
      oauth: () => client.auth.oauth, fitbitRequest,
    });
    const transport = {
      list: (userId, base) => listChanges(request, userId, base, checkRow),
      async put(userId, key, payload, revision) {
        const data = await request(userId, 'rpc/save_training_item', { method: 'POST', body: JSON.stringify({ p_item_key: key, p_payload: payload, p_base_revision: revision }) });
        if (typeof data?.ok !== 'boolean') throw Error('同期結果を確認できません。');
        checkRow(data.item, userId);
        return data;
      },
    };
    function renderConflict() {
      const first = Object.entries(engine?.conflicts || {})[0];
      element('cloudConflict').hidden = !first;
      if (!first) return;
      const [key, remote] = first;
      const local = read(engine.meta.base)[key];
      function describe(payload) {
        if (!payload) return '削除済み';
        if (key === 'menus') {
          const order = model.rotationOf(payload).map(id => payload[id]?.label || id).join(' → ');
          const menus = model.menuIds(payload).map(id => payload[id].label + '\n' +
            payload[id].exercises.map(([name, count, , assist]) => name + ' ' + count + 'セット' + (assist ? ' 補助' + assist + ' kg' : '')).join('\n'));
          return [order, ...menus].join('\n\n');
        }
        return payload.date + ' · ' + model.recordLabel(payload) + '\n' + payload.exercises.map(exercise =>
          exercise.name + '\n' + exercise.sets.filter(model.entered).map(set =>
            (set.w === '' && !model.isBodyweight(exercise) ? '未入力' : model.weightText(exercise, set)) + ' × ' + set.r + '回').join(' / ')).join('\n');
      }
      element('localConflict').textContent = describe(local);
      element('remoteConflict').textContent = describe(TrainingSync.valueOf(remote));
    }
    function schedule(delay = 800) {
      clearTimeout(retryTimer);
      if (!session || stopped || blocked() || !navigator.onLine) return;
      retryTimer = setTimeout(() => { void sync(); }, delay);
    }
    async function sync() {
      if (!session || stopped || blocked() || !engine) return;
      if (!navigator.onLine) { setStatus('pending'); return; }
      await engine.sync();
    }
    function resetAccountViews() {
      fitbit.reset();
      review.reset(); transfer?.reset();
      invitations.reset();
      requests.setUser(null);
      measurements?.setUser(null);
      imports?.setUser(null);
      element('connectionPanel').hidden = true;
      element('connectionLogin').hidden = false;
    }
    async function useSession(next) {
      if (stopped) return;
      try {
        const changedUser = session?.user.id !== next?.user.id;
        if (changedUser) { fitbit.reset(); review.reset(); transfer?.reset(); invitations.reset(); }
        engine.bind(next?.user.id || null);
        session = next;
        requests.setUser(blocked() ? null : next?.user.id || null);
        measurements?.setUser(blocked() ? null : next?.user.id || null, request);
        imports?.setUser(blocked() ? null : next?.user.id || null, request, async () => {
          await sync();
          if (blocked() || stopped || !session || syncStatus !== 'synced' || engine.pending().length) return null;
          return engine.meta.base;
        });
        element('cloudLoginForm').hidden = !!next;
        element('cloudCodeForm').hidden = !!next;
        element('cloudSignedIn').hidden = !next;
        element('connectionPanel').hidden = !next || blocked();
        element('connectionLogin').hidden = !!next && !blocked();
        element('cloudEmailDisplay').textContent = next?.user.email || '';
        if (blocked()) fitbit.reset();
        if (changedUser && !element('settings').hidden) void showInvites();
        if (next) { element('cloudCode').value = ''; lastError = ''; schedule(0); }
        else { clearTimeout(retryTimer); setStatus('ログインして同期'); }
      } catch (error) {
        engine.bind(null);
        session = null;
        resetAccountViews();
        lastError = error.message;
        setStatus('接続先の確認');
        element('cloudLoginForm').hidden = true;
        element('cloudCodeForm').hidden = true;
        element('cloudSignedIn').hidden = false;
        element('cloudEmailDisplay').textContent = next?.user.email || '';
      }
    }
    async function start() {
      if (initialized || stopped || !configured(config)) return;
      if (starting) return starting;
      element('cloudAction').hidden = false;
      starting = (async () => {
        try {
          const raw = localStorage.getItem(metaKey);
          const meta = raw ? JSON.parse(raw) : TrainingSync.blankMeta();
          engine = new TrainingSync.Engine({ project: config.url, meta, read, apply, applyBatch, canApply, saveMeta: value => localStorage.setItem(metaKey, JSON.stringify(value)), transport, onStatus: setStatus });
          const library = await loadLibrary();
          client = library.createClient(config.url, config.publishableKey, { auth: { storageKey: 'ab-training-auth-' + new URL(config.url).hostname, persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: authFlowForUrl(window.location.href) }, global: { fetch: timeoutFetch } });
          client.auth.onAuthStateChange((event, next) => {
            if (engine.userId && next?.user.id !== engine.userId) {
              engine.bind(null);
              session = null;
              resetAccountViews();
            }
            setTimeout(() => { void useSession(next); }, 0);
          });
          const { data, error } = await client.auth.getSession();
          if (error) throw error;
          initialized = true;
          await useSession(data.session);
          if (!data.session && new URL(window.location.href).searchParams.get('invite') === '1') {
            element('cloudDialog').showModal();
          }
          pullTimer = setInterval(() => { if (!document.hidden) void sync(); }, 30000);
        } catch (error) {
          lastError = error instanceof SyntaxError || !engine ? '同期情報を読み込めません。記録を保護するため同期を停止しています。' : 'ログイン機能を読み込めませんでした。接続を確認して再試行してください。';
          setStatus('同期の準備を確認');
        }
      })().finally(() => { starting = null; });
      return starting;
    }
    element('cloudAction').onclick = async () => {
      element('cloudDialog').showModal();
      if (!initialized) await start();
      else await sync();
    };
    element('closeCloud').onclick = () => element('cloudDialog').close();
    element('cloudEmail').onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        element('cloudCode').focus();
      }
    };
    element('cloudLoginForm').onsubmit = async event => {
      event.preventDefault();
      if (authBusy || Date.now() < sendAvailableAt) return;
      if (!client) { element('cloudMessage').textContent = '接続の準備が完了していません。'; return; }
      authBusy = true;
      updateAuthButtons();
      element('cloudMessage').textContent = '確認コードを送っています…';
      try {
        const { error } = await client.auth.signInWithOtp({ email: element('cloudEmail').value.trim(), options: { shouldCreateUser: false, emailRedirectTo: config.redirectUrl } });
        if (error) throw error;
        element('cloudCode').value = '';
        element('cloudMessage').textContent = 'コードを送りました。メールで数字を確認して、この画面に入力してください。';
        waitToResend();
        element('cloudCode').focus();
      } catch (error) {
        element('cloudMessage').textContent = error?.code === 'signup_disabled'
          ? '初回は招待メールの確認コードを直接入力してください。以前の招待メールの場合は承認リンクを開いてください。'
          : error?.status === 429
            ? 'メールの送信回数の制限に達しました。しばらく待ってから、もう一度お試しください。'
            : '送信できませんでした。通信状態を確認して再試行してください。繰り返し失敗する場合は、この画面をチャットで知らせてください。';
      }
      finally { authBusy = false; updateAuthButtons(); }
    };
    element('cloudCodeForm').onsubmit = async event => {
      event.preventDefault();
      if (authBusy) return;
      if (!client) { element('cloudMessage').textContent = '接続の準備が完了していません。'; return; }
      if (!element('cloudEmail').reportValidity() || !element('cloudCode').reportValidity()) return;
      const email = element('cloudEmail').value.trim();
      const token = element('cloudCode').value.trim();
      authBusy = true;
      updateAuthButtons();
      element('cloudMessage').textContent = 'コードを確認しています…';
      try {
        const { data, error } = await client.auth.verifyOtp({ email, token, type: 'email' });
        if (error) throw error;
        if (!data.session) throw Error('Missing session');
        await useSession(data.session);
        if (session?.user.id === data.session.user.id) element('cloudMessage').textContent = 'ログインしました。記録を同期します。';
      } catch (error) {
        element('cloudMessage').textContent = error?.code === 'otp_expired' || error?.status === 403
          ? 'コードが違うか、有効期限が切れています。最新のメールを確認してください。初回登録で期限が切れた場合は、招待した人に再送を依頼してください。'
          : error?.status === 429
            ? '確認回数の制限に達しました。少し待ってからお試しください。'
            : '確認できませんでした。通信状態を確認して、もう一度お試しください。';
      } finally { authBusy = false; updateAuthButtons(); }
    };
    element('cloudSignOut').onclick = async () => {
      if (!client) return;
      try {
        const { error } = await client.auth.signOut({ scope: 'local' });
        if (error) throw error;
        await useSession(null);
        element('cloudMessage').textContent = 'ログアウトしました。端末の記録は残っています。';
      } catch (error) { element('cloudMessage').textContent = 'ログアウトできませんでした。接続を確認して再試行してください。'; }
    };
    for (const choice of ['local', 'remote']) element('use' + (choice === 'local' ? 'Local' : 'Remote')).onclick = async () => {
      const key = Object.keys(engine?.conflicts || {})[0];
      if (!key || blocked()) return;
      try {
        await engine.resolve(key, choice, value => {
          const history = JSON.parse(localStorage.getItem(recoveryKey) || '[]');
          localStorage.setItem(recoveryKey, JSON.stringify([...history, value].slice(-20)));
        });
        await sync();
      } catch (error) { element('cloudMessage').textContent = '変更を保存できませんでした。ページを閉じずに再試行してください。'; }
    };
    window.addEventListener('online', () => schedule(0));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(0); });
    return {
      start,
      showInvites,
      changed() { if (session && !stopped) { setStatus('pending'); schedule(); } },
      refresh() { schedule(0); },
      stop() {
        stopped = true;
        resetAccountViews();
        clearTimeout(retryTimer);
        clearInterval(pullTimer);
        clearInterval(codeTimer);
        engine?.bind(null);
        setStatus('同期を停止');
      },
      sync,
      get menuSource() {
        if (!session || stopped || blocked() || syncStatus !== 'synced' || engine.pending().includes('menus')) return null;
        return {owner:session.user.id, revision:engine.meta.base.menus?.revision ?? 0};
      },
      get base() { return engine?.meta.base || {}; },
    };
  }
  return { create, configured, metaKey, authFlowForUrl, listChanges };
})();

if (typeof module !== 'undefined') module.exports = TrainingCloud;
