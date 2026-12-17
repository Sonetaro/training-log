'use strict';

function createFeatureRequests({ element, request }) {
  const panel = element('requests');
  const field = element('requestBody');
  const message = element('requestMessage');
  const list = element('requestList');
  const more = element('moreRequests');
  const statuses = ['未検討', '採用', '保留', '実装済み'];
  let userId = null;
  let pending = null;
  let cursor = null;
  let busy = false;
  let generation = 0;

  function setBusy(value) {
    busy = value;
    element('sendRequest').disabled = element('reloadRequests').disabled = more.disabled = value;
    for (const control of list.querySelectorAll('select')) control.disabled = value;
  }

  function setUser(next) {
    if (userId === next) return;
    generation++;
    userId = next;
    pending = cursor = null;
    field.value = message.textContent = '';
    list.replaceChildren();
    more.hidden = true;
    element('requestTitle').textContent = '送信したリクエスト';
    element('requestLogin').hidden = !!next;
    element('requestPanel').hidden = !next;
    setBusy(false);
    if (!next) panel.open = false;
    else if (panel.open) void load();
  }

  async function run(body, onSuccess, onError) {
    if (!userId || busy) return;
    const current = generation;
    setBusy(true);
    message.textContent = '';
    try {
      const result = await request(userId, 'rpc/feature_requests', {
        method: 'POST', body: JSON.stringify(body),
      });
      if (current === generation) onSuccess(result);
    } catch {
      if (current === generation) onError();
    } finally {
      if (current === generation) setBusy(false);
    }
  }

  function review(item, select) {
    return run({ p_action: 'review', p_id: item.id, p_revision: item.revision, p_status: select.value },
      result => {
        if (result.conflict) {
          select.value = item.status;
          message.textContent = '別の端末で変更されました。「更新」で最新の状態を確認してください。';
          return;
        }
        item.status = result.status;
        item.revision = result.revision;
        message.textContent = '対応状況を更新しました。';
      },
      () => {
        select.value = item.status;
        message.textContent = '変更結果を確認できません。「更新」で確認してください。';
      });
  }

  function renderItem(item, owner) {
    const row = document.createElement('article');
    const header = document.createElement('div');
    header.className = 'row between';
    const label = document.createElement('small');
    const date = new Date(item.created_at).toLocaleDateString('ja-JP');
    label.textContent = owner ? date + ' · ' + item.email : date;
    const status = document.createElement(owner ? 'select' : 'strong');
    if (owner) {
      status.setAttribute('aria-label', '対応状況 ' + item.body.slice(0, 30));
      for (const value of statuses) status.add(new Option(value, value));
      status.value = item.status;
      status.onchange = () => review(item, status);
    } else status.textContent = item.status;
    const body = document.createElement('p');
    body.textContent = item.body;
    header.append(label, status);
    row.append(header, body);
    return row;
  }

  function load(before = null, notice = '') {
    return run({ p_action: 'list', p_id: before }, result => {
      const rows = result.items.map(item => renderItem(item, result.owner));
      element('requestTitle').textContent = result.owner ? '全員のリクエスト' : '送信したリクエスト';
      if (before === null) list.replaceChildren();
      list.append(...rows);
      if (!list.childElementCount) list.textContent = 'まだリクエストはありません。';
      cursor = result.items.at(-1)?.id;
      more.hidden = !result.more;
      message.textContent = notice;
    }, () => {
      message.textContent = notice + '一覧を取得できません。「更新」で再試行してください。';
    });
  }

  element('requestLogin').onclick = () => element('cloudAction').click();
  panel.ontoggle = () => { if (panel.open && userId) void load(); };
  element('reloadRequests').onclick = () => load();
  more.onclick = () => load(cursor);
  element('requestForm').onsubmit = async event => {
    event.preventDefault();
    if (!userId || busy) return;
    const body = field.value.trim();
    if (!body) {
      message.textContent = 'リクエストの内容を入力してください。';
      field.focus();
      return;
    }
    if (pending?.body !== body) pending = { body, id: crypto.randomUUID() };
    let sent = false;
    const current = generation;
    await run({ p_action: 'submit', p_body: body, p_submission: pending.id }, () => {
      sent = true;
      pending = null;
      if (field.value.trim() === body) field.value = '';
    }, () => {
      message.textContent = '送信結果を確認できません。通信状態を確認して再送してください。';
    });
    if (sent && current === generation) await load(null, 'リクエストを送りました。');
  };
  return { setUser };
}
