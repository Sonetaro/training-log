'use strict';

function createInvitations({ element, request }) {
  const panel = element('invitations');
  const access = element('inviteAccess');
  const list = element('inviterList');
  const message = element('inviteMessage');
  const errors = {
    limited: '同じ宛先への再送は1分後から、招待は1時間に5回までです。時間をおいてお試しください。',
    invalid_target: '登録を完了した他のユーザーのメールアドレスを入力してください。',
    invalid: 'メールアドレスを確認してください。',
    send_failed: '招待メールを送信できませんでした。宛先を確認して、時間をおいて再試行してください。',
  };
  let generation = 0;
  let busy = false;

  function reset() {
    generation++;
    busy = false;
    panel.open = access.open = false;
    panel.hidden = access.hidden = element('inviteError').hidden = true;
    list.replaceChildren();
    element('inviteEmail').value = element('grantEmail').value = '';
    message.textContent = '';
    setBusy(false);
  }

  function setBusy(value) {
    busy = value;
    for (const control of panel.querySelectorAll('button, input')) control.disabled = value;
  }

  function render(result) {
    panel.hidden = !['owner', 'inviter'].includes(result.role);
    access.hidden = result.role !== 'owner';
    list.replaceChildren();
    if (access.hidden) return;
    for (const email of result.inviters) {
      const row = document.createElement('div');
      row.className = 'row between';
      const label = document.createElement('span');
      label.textContent = email;
      const button = document.createElement('button');
      button.textContent = '取り消す';
      button.className = 'text-button danger';
      button.onclick = () => {
        if (confirm(email + ' の招待権限を取り消しますか？')) void run('revoke', email);
      };
      row.append(label, button);
      list.append(row);
    }
  }

  async function run(action, email) {
    if (busy) return;
    const current = generation;
    setBusy(true);
    element('inviteError').hidden = true;
    message.textContent = action === 'invite' ? '招待メールを送っています…' : '';
    try {
      const result = await request({ action, email });
      if (generation !== current) return;
      if (result.error === 'forbidden') { reset(); return; }
      if (errors[result.error]) { message.textContent = errors[result.error]; return; }
      if (result.error) throw Error('Invitation request failed');
      if (action === 'invite') {
        if (result.status === 'registered') {
          message.textContent = '登録済みです。本人のアプリからログイン用のコードを送れます。';
        } else if (result.status === 'sent') {
          element('inviteEmail').value = '';
          message.textContent = email + ' に招待メールを送りました。';
        } else throw Error('Unknown invitation status');
      } else {
        render(result);
        if (action === 'grant') {
          element('grantEmail').value = '';
          message.textContent = '招待権限を付与しました。';
        }
        if (action === 'revoke') message.textContent = '招待権限を取り消しました。';
      }
    } catch {
      if (generation !== current) return;
      if (action === 'status') {
        reset();
        element('inviteError').hidden = false;
      } else {
        message.textContent = '結果を確認できませんでした。通信状態を確認してから、もう一度お試しください。';
      }
    } finally {
      if (generation === current) setBusy(false);
    }
  }

  for (const action of ['invite', 'grant']) {
    element(action + 'Form').onsubmit = event => {
      event.preventDefault();
      const email = element(action + 'Email').value.trim();
      if (action === 'grant' && !confirm(email + ' に友人を招待する権限を付与しますか？')) return;
      return run(action, email);
    };
  }
  const refresh = () => run('status');
  element('retryInvites').onclick = refresh;
  return { reset, refresh };
}
