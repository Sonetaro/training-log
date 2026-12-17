'use strict';

const measurementFields = [
  ['weight_kg', 'bodyWeight', '体重', 'kg'],
  ['body_fat_pct', 'bodyFat', '体脂肪率', '%'],
  ['muscle_kg', 'bodyMuscle', '筋肉量', 'kg'],
];

function parseMeasurements(values) {
  const result = {};
  for (const [key, id, label] of measurementFields) {
    const text = values[id].normalize('NFKC').trim().replace(',', '.');
    const value = text === '' ? null : Number(text);
    if (value !== null) {
      if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text)) throw Error(label + 'は小数第2位までの数字で入力してください。');
      if (key === 'body_fat_pct') {
        if (value > 100) throw Error('体脂肪率は0〜100%で入力してください。');
      } else if (value <= 0 || value >= 1000) throw Error(label + 'は0より大きく1,000未満の値で入力してください。');
    }
    result[key] = value;
  }
  if (Object.values(result).every(value => value === null)) throw Error('測定値を1つ以上入力してください。');
  if (result.weight_kg !== null && result.muscle_kg > result.weight_kg) throw Error('筋肉量が体重を超えています。入力を確認してください。');
  return result;
}

function createMeasurements({ element, model, displayDate, bindDateArrow }) {
  const date = element('bodyDate');
  const status = element('bodyStatus');
  const save = element('bodySave');
  const remove = element('bodyDelete');
  const list = element('bodyList');
  const more = element('bodyMore');
  const inputs = measurementFields.map(([, id]) => element(id));
  const controls = [date, ...inputs, save, remove, more, element('bodyPrev'), element('bodyNext'), element('bodyToday')];
  const rows = new Map();
  let selected, user, request, generation = 0, limit = 30;
  let busy = false, ready = false, dirty = false;

  function lock(value) {
    busy = value;
    for (const control of controls) control.disabled = busy || !ready;
    element('bodyReload').disabled = busy;
  }

  function renderHistory() {
    const days = [...rows.keys()].sort().reverse();
    more.hidden = days.length <= limit;
    list.replaceChildren();
    if (!days.length) list.textContent = 'まだ測定記録はありません。';
    for (const day of days.slice(0, limit)) {
      const row = rows.get(day);
      const button = document.createElement('button');
      button.className = 'body-history';
      if (day === selected) button.setAttribute('aria-current', 'date');
      const labels = [displayDate(day)];
      const cells = [day.replaceAll('-', '/')];
      for (const [key, , name, unit] of measurementFields) {
        const value = row[key];
        cells.push(value === null ? '—' : String(value));
        if (value !== null) labels.push(name + ' ' + value + unit);
      }
      for (const text of cells) {
        const cell = document.createElement('span');
        cell.textContent = text;
        button.append(cell);
      }
      button.setAttribute('aria-label', labels.join('、'));
      button.onclick = () => { if (select(day)) window.scrollTo(0, 0); };
      list.append(button);
    }
  }

  function render() {
    date.value = selected;
    element('bodyDateLabel').textContent = displayDate(selected);
    const row = rows.get(selected);
    for (const [key, id] of measurementFields) element(id).value = String(row?.[key] ?? '');
    save.textContent = row ? '変更を保存' : '保存する';
    remove.hidden = !row;
    dirty = false;
    renderHistory();
  }

  function canDiscard() {
    return !dirty || confirm('保存していない測定値を破棄しますか？');
  }

  function select(day) {
    if (busy || !ready || !model.validDate(day) || day === selected || !canDiscard()) {
      date.value = selected;
      return false;
    }
    selected = day;
    status.textContent = '';
    render();
    return true;
  }

  async function open() {
    if (!user || busy || dirty) return;
    const current = generation;
    lock(true);
    status.textContent = '読み込み中…';
    try {
      const latest = new Map();
      let cursor = '';
      for (;;) {
        const query = new URLSearchParams({
          select: 'measured_on,weight_kg,body_fat_pct,muscle_kg,revision',
          user_id: 'eq.' + user, order: 'measured_on.desc', limit: '500',
        });
        if (cursor) query.set('measured_on', 'lt.' + cursor);
        const page = await request(user, 'body_measurements?' + query, { cache: 'no-store' });
        if (current !== generation) return;
        for (const row of page) {
          if (!model.validDate(row.measured_on) || !row.revision || latest.has(row.measured_on)) throw Error();
          latest.set(row.measured_on, row);
        }
        if (page.length < 500) break;
        cursor = page.at(-1).measured_on;
      }
      rows.clear();
      latest.forEach((row, day) => rows.set(day, row));
      ready = true;
      render();
      status.textContent = '';
    } catch {
      if (current === generation) status.textContent = '測定履歴を取得できません。「更新」で再試行してください。';
    } finally {
      if (current === generation) lock(false);
    }
  }

  async function write(deleting) {
    if (!user || busy || !ready) return;
    const row = rows.get(selected);
    const current = generation;
    let values;
    if (deleting) {
      if (!row || !confirm(displayDate(selected) + 'の体組成の記録を削除しますか？')) return;
    } else {
      try {
        values = parseMeasurements(Object.fromEntries(measurementFields.map(([, id]) => [id, element(id).value])));
      } catch (error) { status.textContent = error.message; return; }
      if (!row) values.measured_on = selected;
    }
    const filters = row ? '?' + new URLSearchParams({
      user_id: 'eq.' + user, measured_on: 'eq.' + selected, revision: 'eq.' + row.revision,
    }) : '';
    lock(true);
    status.textContent = deleting ? '削除中…' : '保存中…';
    try {
      const result = await request(user, 'body_measurements' + filters, {
        method: deleting ? 'DELETE' : row ? 'PATCH' : 'POST',
        headers: { Prefer: 'return=representation' }, body: JSON.stringify(values),
      });
      if (current !== generation) return;
      if (!result.length) throw Object.assign(Error(), { status: 409 });
      if (result.length !== 1 || result[0].measured_on !== selected || !result[0].revision) throw Error();
      if (deleting) rows.delete(selected);
      else rows.set(selected, result[0]);
      render();
      status.textContent = deleting ? '削除しました。' : '保存しました。';
    } catch (error) {
      if (current === generation) status.textContent = error.status === 409
        ? 'この日の記録が変わっています。入力値を控えて「更新」で確認してください。'
        : '通信結果を確認できません。入力値を控えて「更新」で確認してください。';
    } finally {
      if (current === generation) lock(false);
    }
  }

  function setUser(next, send) {
    if (user === next) return;
    generation++;
    user = next;
    request = send;
    ready = dirty = false;
    limit = 30;
    selected = model.dateKey();
    rows.clear();
    render();
    lock(false);
    status.textContent = '';
    element('bodyGuest').hidden = !!user;
    element('bodyPanel').hidden = !user;
    if (user && !element('measurements').hidden) void open();
  }

  element('bodyForm').oninput = () => { dirty = true; status.textContent = '未保存'; };
  element('bodyForm').onsubmit = event => { event.preventDefault(); return write(false); };
  remove.onclick = () => write(true);
  element('bodyLogin').onclick = () => element('cloudAction').click();
  element('bodyReload').onclick = async () => {
    if (busy || !canDiscard()) return;
    if (dirty) render();
    await open();
  };
  more.onclick = () => { limit += 30; renderHistory(); };
  date.onchange = () => select(date.value);
  element('bodyToday').onclick = () => select(model.dateKey());
  const move = step => select(model.shiftDate(selected, step));
  bindDateArrow(element('bodyPrev'), -1, move);
  bindDateArrow(element('bodyNext'), 1, move);
  return { setUser, open };
}

if (typeof module !== 'undefined') module.exports = { createMeasurements, parseMeasurements };
