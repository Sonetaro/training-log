'use strict';

const model = TrainingModel;
const element = id => document.getElementById(id);
const storageKey = 'ab-training-data-v2';
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
let storageBlocked = false;
let cloud;
let menuDirty = false;
let data, needsMigration = false;
try {
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    data = JSON.parse(saved);
    if (!model.validateData(data)) throw Error('保存データの形式を確認できません');
  } else {
    needsMigration = true;
    data = model.migrate(JSON.parse(localStorage.getItem('ab-training-log-v1') || '[]'), JSON.parse(localStorage.getItem('ab-training-draft-v1') || 'null'));
  }
} catch (error) {
  data = model.empty();
  storageBlocked = true;
  element('warning').hidden = false;
  element('warning').textContent = '保存データを読み込めませんでした。元のデータを保護するため上書きを停止しています。このページを開いたまま、チャットで状況を伝えてください。';
}
data.menus ??= model.clone(TrainingConfig.menus);
{
  const upgraded = model.upgradeMenus(data);
  needsMigration ||= upgraded !== data;
  data = upgraded;
}
let menuDraft = editableMenus(data.menus);
let state = recordForDate(model.dateKey());
let openedExercise = null;
for (const timer of Object.values(data.timers)) timer.startedAt = null;

function persist(syncHistory = true) {
  if (syncHistory) {
    state.draftUpdated = new Date().toISOString();
    data.history = model.syncRecord(data.history, state, state.draftUpdated);
  }
  data.drafts[state.id] = model.clone(state);
  data.currentId = state.id;
  if (storageBlocked) {
    element('saveStatus').textContent = '保存を停止しています';
    return false;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(data));
    element('saveStatus').textContent = '';
    element('warning').hidden = true;
    cloud?.changed();
    return true;
  } catch (error) {
    storageBlocked = true;
    cloud?.stop();
    element('saveStatus').textContent = '保存できませんでした';
    element('warning').hidden = false;
    element('warning').textContent = '端末への保存に失敗しました。ページを閉じずに、ブラウザーの保存容量・設定を確認してください。';
    return false;
  }
}

function setText(exercise, set) {
  return model.weightText(exercise, set) + ' × ' + set.r + '回';
}

function timeText(set) {
  if (!set.recordedAt || !Number.isFinite(Date.parse(set.recordedAt))) return '';
  return new Date(set.recordedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function timeMarkup(set) {
  const text = timeText(set);
  return text ? '<time datetime="' + escapeHTML(set.recordedAt) + '" title="入力・修正時刻：' + escapeHTML(new Date(set.recordedAt).toLocaleString('ja-JP')) + '">' + text + '</time>' : '';
}

function updateSummary() {
  const records = [...data.history.filter(record => record.date === state.date && record.id !== state.id), state];
  element('totalSets').textContent = records.reduce((sum, record) => sum + model.countSets(record), 0);
  element('totalVolume').textContent = records.reduce((sum, record) => sum + record.exercises.reduce((total, exercise) => total + model.volume(exercise), 0), 0).toLocaleString('ja-JP', { maximumFractionDigits: 1 });
}

function exerciseSummary(exercise) {
  const sets = exercise.sets.filter(set => model.validSet(exercise, set));
  return sets.length ? sets.map(set => setText(exercise, set)).join(' / ') : '未入力 · ' + exercise.sets.length + 'セット';
}

function displayDate(date) {
  const weekday = '日月火水木金土'[new Date(date + 'T12:00:00').getDay()];
  return date.replaceAll('-', '/') + '(' + weekday + ')';
}

function setInfo(exercise, set) {
  const info = [timeMarkup(set)];
  if (!model.isBodyweight(exercise) && model.validSet(exercise, set) && Number(set.w) > 0) {
    const reps = Number(set.r);
    const estimate = Number(set.w) * (reps === 1 ? 1 : 1 + reps / 30);
    info.push('推定1RM ' + Number(estimate.toFixed(1)) + ' kg');
  }
  return info.filter(Boolean).join(' · ');
}

function setRow(exercise, i, j) {
  const set = exercise.sets[j] || model.blankSet();
  const label = escapeHTML(model.displayName(exercise.name)) + ' ' + (j + 1);
  const bodyweight = model.isBodyweight(exercise);
  const previousWeight = exercise.sets[j - 1]?.w;
  const assist = model.assisted(exercise, set);
  const magnitude = assist && set.w !== '' ? Math.abs(Number(set.w)) : set.w;
  const hint = assist ? exercise.assistKg || 'kg' : bodyweight ? '自重' : 'kg';
  const weightField = `<input type="number" inputmode="decimal" step="any" min="0" aria-label="${label} 重量" data-exercise="${i}" data-set="${j}" data-field="w" placeholder="${hint}" value="${escapeHTML(magnitude)}">`;
  const switchMode = `<button data-load="${i},${j}" aria-label="${label} 補助モード" aria-pressed="${assist}" title="加重と補助を切り替え">${assist ? '補助' : '加重'}</button>`;
  return `<div class="set-entry"><div class="setgrid${bodyweight ? ' body-load' : ''}"><span>${j + 1}</span>
    <button class="repeat-weight" data-repeat="${i},${j}" aria-label="${label} 前のセットの重量をコピー" title="前の重量をコピー" ${model.numeric(previousWeight) ? '' : 'disabled'}>↑</button>
    ${bodyweight ? '<div class="load-entry">' + switchMode + weightField + '</div>' : weightField}
    <input type="number" inputmode="numeric" min="1" step="1" aria-label="${label} 回数" data-exercise="${i}" data-set="${j}" data-field="r" placeholder="回" value="${escapeHTML(set.r)}">
    <button class="remove" aria-label="${label} セット削除" data-remove="${i},${j}" ${j >= exercise.sets.length ? 'disabled' : ''}>×</button></div>
    <span class="set-time" id="time-${i}-${j}">${setInfo(exercise,set)}</span></div>`;
}

// The extra row becomes part of the record only when someone types in it.
function visibleSetCount(exercise) {
  const sets = exercise.sets;
  const extra = !sets.length || model.validSet(exercise, sets.at(-1));
  return Math.min(200, sets.length + Number(extra));
}

function exerciseContent(exercise, i) {
  const prior = model.previous(data.history, state, exercise.name);
  const previous = prior ? '前回 ' + displayDate(prior.date) + '<br>' + prior.sets.map(set =>
    '<span>' + escapeHTML(setText({ ...exercise, bodyweight: prior.bodyweight }, set)) + '</span>').join(' / ') : '前回の記録なし';
  const rows = Array.from({length: visibleSetCount(exercise)}, (_, j) => setRow(exercise, i, j)).join('');
  return `<div class="exercise-content"><p class="previous">${previous}</p>
      <div class="setgrid set-heading${model.isBodyweight(exercise) ? ' body-load' : ''}"><span>組</span><span></span><span>重量 kg</span><span>回数</span><span></span></div>
      <div id="rows-${i}">${rows}</div>
      <details class="exercise-options"><summary>種目の設定</summary><label class="checkbox"><input type="checkbox" data-bodyweight="${i}" ${model.isBodyweight(exercise) ? 'checked' : ''}>自重種目（重量なしで記録）</label>
      <button class="text-button danger" data-delete-exercise="${i}">種目を削除</button></details></div>`;
}

function renderExercises() {
  element('exercises').innerHTML = state.exercises.map((exercise, i) => {
    const open = openedExercise === exercise.name;
    return `<details class="exercise" data-exercise="${i}" ${open ? 'open' : ''}>
      <summary><h3 class="exercise-title">${escapeHTML(model.displayName(exercise.name))}</h3><span class="exercise-summary" id="summary-${i}">${escapeHTML(exerciseSummary(exercise))}</span></summary>
      ${open ? exerciseContent(exercise, i) : ''}</details>`;
  }).join('') || '<p class="muted">種目を追加して記録を始めましょう。</p>';
}

function renderRecord() {
  element('date').value = state.date;
  element('dateLabel').textContent = displayDate(state.date);
  const ids = model.menuIds(data.menus);
  if (!ids.includes(state.mode)) ids.push(state.mode);
  element('dayMenus').replaceChildren(...ids.map(id => {
    const button = document.createElement('button');
    button.dataset.mode = id;
    button.textContent = data.menus[id]?.label || model.recordLabel(state, data.menus);
    button.classList.toggle('active', id === state.mode);
    button.setAttribute('aria-pressed', id === state.mode);
    return button;
  }));
  renderExercises();
  updateSummary();
}

function setTab(tab) {
  for (const name of ['record', 'history', 'measurements', 'settings']) element(name).hidden = name !== tab;
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (tab === 'history') renderHistory();
  if (tab === 'measurements') void measurements.open();
  if (tab === 'settings') {
    renderMenus();
    void cloud?.showInvites();
  }
  window.scrollTo(0, 0);
}

function recordForDate(date) {
  const drafts = Object.values(data.drafts).filter(record => record.date === date)
    .sort((left, right) => String(right.draftUpdated || '').localeCompare(String(left.draftUpdated || '')));
  const entered = drafts.find(record => record.exercises.some(exercise => exercise.sets.some(model.entered)));
  const existing = entered || model.latest(data.history, record => record.date === date);
  if (existing) return model.clone(existing);
  const suggested = model.fresh(data.history, date, undefined, data.menus);
  const draft = drafts.find(item => item.mode === suggested.mode && item.cycleStep === suggested.cycleStep);
  return draft ? model.clone(draft) : suggested;
}

function changeDate(date) {
  if (!model.validDate(date)) { element('date').value = state.date; return; }
  if (date === state.date) return;
  persist(false);
  state = recordForDate(date);
  openedExercise = null;
  persist(false);
  renderRecord();
  element('toast').textContent = '';
}

let historyView = 'log';
let calendarMonth = state.date.slice(0, 7);
let selectedDay = '';

function renderCalendar(records) {
  const first = new Date(calendarMonth + '-01T12:00:00');
  const year = first.getFullYear(), month = first.getMonth();
  const days = new Date(year, month + 1, 0).getDate();
  const marked = new Set(records.map(record => record.date));
  const cells = Array.from('日月火水木金土', day => '<span>' + day + '</span>');
  for (let i = 0; i < first.getDay(); i++) cells.push('<span></span>');
  for (let i = 1; i <= days; i++) {
    const date = calendarMonth + '-' + String(i).padStart(2, '0');
    cells.push(marked.has(date)
      ? `<button data-history-day="${date}" aria-label="${displayDate(date)} トレーニング記録" aria-pressed="${date === selectedDay}">${i}</button>`
      : '<span>' + i + '</span>');
  }
  element('monthLabel').textContent = year + '年' + (month + 1) + '月';
  element('monthDays').innerHTML = cells.join('');
}

function renderHistory() {
  let records = model.sortHistory(data.history);
  const calendar = historyView === 'calendar';
  element('historyCalendar').hidden = !calendar;
  document.querySelectorAll('[data-history-view]').forEach(button => {
    const active = button.dataset.historyView === historyView;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active);
  });
  if (calendar) {
    renderCalendar(records);
    records = records.filter(record => record.date === selectedDay);
  }
  element('historyList').innerHTML = records.map(record => '<article class="history-item"><div class="row between"><strong>' + displayDate(record.date) + '　' + escapeHTML(model.recordLabel(record, data.menus)) + '</strong><span class="muted">' + model.countSets(record) + ' セット</span></div>' + record.exercises.map(exercise => '<div class="history-exercise"><b>' + escapeHTML(model.displayName(exercise.name)) + '</b>' + exercise.sets.filter(set => model.validSet(exercise, set)).map(set => '<div class="history-set"><span>' + escapeHTML(setText(exercise, set)) + '</span><span class="history-time">' + setInfo(exercise, set) + '</span></div>').join('') + '</div>').join('') + '<div class="row"><button data-edit="' + escapeHTML(record.id) + '">編集</button><button class="text-button danger" data-delete="' + escapeHTML(record.id) + '">削除</button></div></article>').join('') || (calendar && data.history.length ? '' : '<p class="muted">まだ記録がありません。</p>');
}

function openPicker() {
  element('suggestions').innerHTML = model.recommendations(data.history, state, data.menus).map(item => '<button data-select-exercise="' + escapeHTML(item.name) + '"><span>' + escapeHTML(item.name) + '</span><small>' + (item.frequency ? item.frequency + '回の記録' : '未記録') + '</small></button>').join('');
  element('customExerciseForm').reset();
  showAssistance(element('customAssist'), false);
  element('picker').showModal();
}

function showAssistance(input, visible) {
  input.disabled = input.parentElement.hidden = !visible;
  if (!visible) input.value = '';
}

element('customBodyweight').onchange = event => showAssistance(element('customAssist'), event.target.checked);

function addExercise(name, bodyweight, assistance) {
  name = name.trim();
  if (!name || state.exercises.some(exercise => exercise.name === name)) { alert('種目名が空欄か、同じ種目がすでにあります。'); return; }
  const preset = model.menuIds(data.menus).flatMap(id => data.menus[id].exercises).find(item => item[0] === name);
  const assistKg = bodyweight === undefined ? preset?.[3] : Number(assistance);
  bodyweight ??= preset?.[2] ?? model.isBodyweight({ name });
  state.exercises.push({ name, bodyweight, ...(bodyweight && model.validAssist(assistKg) ? {assistKg} : {}), sets: [model.blankSet()] });
  openedExercise = name;
  persist();
  renderExercises();
  element('picker').close();
}

function editableMenus(menus) {
  return { ...model.clone(menus), rotation: [...model.rotationOf(menus)] };
}

function renderRotation() {
  const ids = model.menuIds(menuDraft);
  const steps = menuDraft.rotation;
  element('rotation').innerHTML = steps.map((id, i) => {
    const options = ids.map(key => '<option value="' + key + '"' + (key === id ? ' selected' : '') + '>' +
      escapeHTML(menuDraft[key].label || '未入力') + '</option>').join('');
    return '<div class="rotation-row"><span>' + (i + 1) + '</span><select data-step="' + i +
      '" aria-label="' + (i + 1) + '番目のメニュー">' + options + '</select><button type="button" data-drop-step="' +
      i + '" aria-label="' + (i + 1) + '番目を外す"' + (steps.length === 1 ? ' disabled' : '') + '>×</button></div>';
  }).join('');
  element('addStep').disabled = steps.length >= model.maxSteps;
  element('addMenu').disabled = ids.length >= model.maxMenus;
}

function markMenuDirty() {
  menuDirty = true;
  element('menuStatus').textContent = '変更はまだ保存されていません';
}

element('rotation').addEventListener('change', event => {
  menuDraft.rotation[Number(event.target.dataset.step)] = event.target.value;
  markMenuDirty();
});
element('addStep').onclick = () => {
  if (menuDraft.rotation.length >= model.maxSteps) return;
  menuDraft.rotation.push(model.menuIds(menuDraft)[0]);
  markMenuDirty();
  renderRotation();
  element('rotation').querySelector('select[data-step="' + (menuDraft.rotation.length - 1) + '"]').focus();
};
element('addMenu').onclick = () => {
  const ids = model.menuIds(menuDraft);
  if (ids.length >= model.maxMenus) return;
  const id = 'M' + Date.now().toString(16).padStart(12, '0') + model.uid().replaceAll('-', '').slice(-20);
  menuDraft[id] = { label: 'メニュー' + (ids.length + 1), exercises: [['', 3, false]] };
  if (menuDraft.rotation.length < model.maxSteps) menuDraft.rotation.push(id);
  markMenuDirty();
  renderMenus();
  element('menu-label-' + id).select();
};

function renderMenus() {
  renderRotation();
  const ids = model.menuIds(menuDraft);
  element('menuSettings').innerHTML = ids.map(mode => {
    const menu = menuDraft[mode];
    const label = escapeHTML(menu.label);
    return (
    '<section class="menu-group"><div class="row between"><label for="menu-label-' + mode + '">メニュー名</label><button type="button" class="text-button danger" data-drop-menu="' + mode + '"' + (ids.length === 1 ? ' disabled' : '') + '>メニューを削除</button></div><input id="menu-label-' + mode + '" data-menu-mode="' + mode + '" data-menu-field="label" value="' + escapeHTML(menu.label) + '" maxlength="80" required>' +
    '<div class="menu-heading"><span>種目</span><span>セット数</span><span></span></div>' +
    menu.exercises.map(([name, count, bodyweight, assistKg], index) =>
      '<div class="menu-exercise"><div class="menu-fields"><input aria-label="' + label + ' ' + (index + 1) + ' 種目名" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="name" value="' + escapeHTML(name) + '" maxlength="80" required><input type="number" inputmode="numeric" aria-label="' + label + ' ' + (index + 1) + ' セット数" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="count" value="' + escapeHTML(count) + '" min="1" max="30" step="1" required><button type="button" class="remove" data-menu-remove="' + mode + ',' + index + '" aria-label="' + label + ' ' + (index + 1) + ' 種目を削除">×</button></div><div class="load-options"><label class="checkbox"><input type="checkbox" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="bodyweight"' + ((bodyweight ?? model.isBodyweight({ name })) ? ' checked' : '') + '>自重</label>' +
      '<label' + ((bodyweight ?? model.isBodyweight({ name })) ? '' : ' hidden') + '>補助 kg<input type="number" inputmode="decimal" min="0" max="999.99" step="any" placeholder="なし" aria-label="' + label + ' ' + (index + 1) + ' 補助 kg" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="assist" value="' + escapeHTML(assistKg) + '"' + ((bodyweight ?? model.isBodyweight({ name })) ? '' : ' disabled') + '></label></div></div>'
    ).join('') + '<button type="button" class="text-button" data-menu-add="' + mode + '"' + (menu.exercises.length >= 30 ? ' disabled' : '') + '>＋ 種目を追加</button></section>'
    );
  }).join('');
}

element('menuSettings').addEventListener('input', event => {
  const input = event.target, field = input.dataset;
  if (!field.menuField) return;
  const menu = menuDraft[field.menuMode];
  if (field.menuField === 'label') {
    menu.label = input.value;
    renderRotation();
  }
  else {
    const exercise = menu.exercises[Number(field.menuIndex)];
    if (field.menuField === 'name') {
      exercise[2] ??= model.isBodyweight({ name: exercise[0] });
      exercise[0] = input.value;
    }
    if (field.menuField === 'count') exercise[1] = input.value === '' ? '' : Number(input.value);
    if (field.menuField === 'bodyweight') {
      exercise[2] = input.checked;
      if (!input.checked) exercise.length = 3;
      showAssistance(input.closest('.load-options').querySelector('[data-menu-field="assist"]'), input.checked);
    }
    if (field.menuField === 'assist') {
      exercise[2] = true;
      if (Number(input.value) === 0) exercise.length = 3;
      else exercise[3] = Number(input.value);
    }
  }
  markMenuDirty();
});

element('menuForm').onsubmit = event => {
  event.preventDefault();
  saveMenus(menuDraft);
};
function saveMenus(source) {
  const menus = model.clone(source);
  for (const id of model.menuIds(menus)) {
    const menu = menus[id];
    menu.label = menu.label.trim();
    menu.exercises.forEach(exercise => { exercise[0] = exercise[0].trim(); });
  }
  const labels = model.menuIds(menus).map(id => menus[id].label);
  if (new Set(labels).size !== labels.length) {
    element('menuStatus').textContent = 'メニュー名が重複しています。別の名前を入力してください。';
    return;
  }
  if (!model.validMenus(menus)) {
    element('menuStatus').textContent = '種目名の重複・空欄と、セット数（1〜30）を確認してください。';
    return;
  }
  if (storageBlocked) {
    element('menuStatus').textContent = '保存を停止しています。画面上部の案内を確認してください。';
    return;
  }
  const current = model.clone(data);
  current.drafts[state.id] = model.clone(state);
  current.currentId = state.id;
  const updated = model.applyMenus(current, menus);
  updated.menusEdited = true;
  try {
    localStorage.setItem(storageKey, JSON.stringify(updated));
  } catch (error) {
    element('menuStatus').textContent = '保存できませんでした。ページを閉じずに、ブラウザーの保存容量・設定を確認してください。';
    return;
  }
  data = updated;
  menuDirty = false;
  cloud?.changed();
  state = model.clone(data.drafts[state.id]);
  menuDraft = editableMenus(data.menus);
  openedExercise = null;
  renderRecord();
  renderMenus();
  element('menuStatus').textContent = 'メニューを保存しました';
  return true;
}
element('resetMenus').onclick = () => {
  if (!confirm('メニューの編集内容を初期設定に戻しますか？入力済みの記録はそのまま残ります。')) return;
  menuDraft = editableMenus(TrainingConfig.menus);
  menuDirty = true;
  renderMenus();
  element('menuStatus').textContent = '初期メニューに戻しました。保存すると反映されます。';
};

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const action = button.dataset;
  if (action.tab) setTab(action.tab);
  if (action.historyView) {
    historyView = action.historyView;
    renderHistory();
  }
  if (action.monthStep) {
    const date = new Date(calendarMonth + '-01T12:00:00');
    date.setMonth(date.getMonth() + Number(action.monthStep));
    calendarMonth = model.dateKey(date).slice(0, 7);
    selectedDay = '';
    renderHistory();
  }
  if (action.historyDay) {
    selectedDay = action.historyDay;
    renderHistory();
    element('monthDays').querySelector('[aria-pressed="true"]').focus({preventScroll:true});
  }
  if (action.dropStep !== undefined && menuDraft.rotation.length > 1) {
    menuDraft.rotation.splice(Number(action.dropStep), 1);
    markMenuDirty();
    renderRotation();
  }
  if (action.dropMenu && model.menuIds(menuDraft).length > 1) {
    const id = action.dropMenu;
    if (!confirm('「' + menuDraft[id].label + '」をメニューと順番から外しますか？過去の記録は残ります。')) return;
    delete menuDraft[id];
    menuDraft.rotation = menuDraft.rotation.filter(key => key !== id);
    if (!menuDraft.rotation.length) menuDraft.rotation.push(model.menuIds(menuDraft)[0]);
    markMenuDirty();
    renderMenus();
  }
  if (action.menuAdd) {
    const menu = menuDraft[action.menuAdd];
    if (menu.exercises.length >= 30) return;
    menu.exercises.push(['', 3, false]);
    menuDirty = true;
    renderMenus();
    element('menuStatus').textContent = '変更はまだ保存されていません';
    element('menuSettings').querySelector('[data-menu-mode="' + action.menuAdd + '"][data-menu-index="' + (menu.exercises.length - 1) + '"][data-menu-field="name"]').focus();
  }
  if (action.menuRemove) {
    const [mode, index] = action.menuRemove.split(',');
    if (menuDraft[mode].exercises.length <= 1) {
      element('menuStatus').textContent = '各メニューには1種目以上を残してください。';
      return;
    }
    menuDraft[mode].exercises.splice(Number(index), 1);
    menuDirty = true;
    renderMenus();
    element('menuStatus').textContent = '変更はまだ保存されていません';
  }
  if (action.mode === state.mode) { openedExercise = null; renderExercises(); }
  if (action.mode && action.mode !== state.mode) {
    persist(false);
    const matching = Object.values(data.drafts).find(record => record.date === state.date &&
      record.mode === action.mode && record.exercises.some(exercise => exercise.sets.some(model.entered)));
    const saved = model.latest(data.history, record => record.date === state.date && record.mode === action.mode);
    const blank = Object.values(data.drafts).find(record => record.date === state.date && record.mode === action.mode);
    if (matching || saved) state = model.clone(matching || saved);
    else {
      state = model.fresh(data.history, state.date, action.mode, data.menus);
      if (blank) {
        state.id = blank.id;
        state.exercises = model.clone(blank.exercises);
      }
      state.manualMode = true;
    }
    openedExercise = null;
    persist(false); renderRecord();
  }
  if (action.load) {
    const group = button.closest('.load-entry');
    const input = group.querySelector('input');
    const assist = button.getAttribute('aria-pressed') !== 'true';
    setLoadMode(button, assist);
    if (model.numeric(input.value)) input.dispatchEvent(new Event('input', { bubbles: true }));
    else {
      const exercise = state.exercises[Number(input.dataset.exercise)];
      input.placeholder = assist ? (group.closest('.set-entry').querySelector('[data-field="r"]').value ? 'kg' : exercise.assistKg || 'kg') : '自重';
      input.focus();
    }
  }
  if (action.repeat) {
    const [i, j] = action.repeat.split(',').map(Number);
    const weight = state.exercises[i].sets[j - 1]?.w;
    if (model.numeric(weight)) {
      const input = element('rows-' + i).querySelector('[data-set="' + j + '"][data-field="w"]');
      const switchMode = input.closest('.load-entry')?.querySelector('button');
      if (switchMode) setLoadMode(switchMode, Number(weight) < 0);
      input.value = switchMode ? Math.abs(Number(weight)) : weight;
      input.dispatchEvent(new Event('input', {bubbles: true}));
    }
  }
  if (action.remove) {
    const [exerciseIndex, setIndex] = action.remove.split(',').map(Number);
    const exercise = state.exercises[exerciseIndex];
    if (model.entered(exercise.sets[setIndex]) && !confirm('このセットを削除しますか？')) return;
    exercise.sets.splice(setIndex, 1); openedExercise = exercise.name;
    persist(); renderExercises(); updateSummary();
  }
  if (action.deleteExercise !== undefined && confirm('この種目を今回の記録から削除しますか？')) {
    state.exercises.splice(Number(action.deleteExercise), 1); persist(); renderExercises(); updateSummary();
  }
  if (action.selectExercise) addExercise(action.selectExercise);
  if (action.edit) {
    persist(false);
    state = model.clone(data.drafts[action.edit] || data.history.find(record => record.id === action.edit));
    openedExercise = null;
    persist(false); renderRecord(); setTab('record');
  }
  if (action.delete && confirm('この記録を削除しますか？')) {
    data.history = data.history.filter(record => record.id !== action.delete);
    delete data.drafts[action.delete];
    if (state.id === action.delete) state = model.fresh(data.history, state.date, undefined, data.menus);
    persist(false); renderHistory(); renderRecord();
  }
});

function setLoadMode(button, assist) {
  button.setAttribute('aria-pressed', String(assist));
  button.textContent = assist ? '補助' : '加重';
}

element('exercises').addEventListener('input', event => {
  const input = event.target, field = input.dataset;
  if (!field.field) return;
  if (input.validity.badInput) {
    input.setAttribute('aria-invalid', 'true');
    element('saveStatus').textContent = '数値を確認してください';
    return;
  }
  input.setAttribute('aria-invalid', !input.validity.valid);
  const exerciseIndex = Number(field.exercise), setIndex = Number(field.set);
  const exercise = state.exercises[exerciseIndex];
  const entry = input.closest('.set-entry');
  const mode = entry.querySelector('[data-load]');
  const weight = entry.querySelector('[data-field="w"]');
  if (mode && field.field === 'w' && Number(input.value) < 0) {
    setLoadMode(mode, true);
    input.value = Math.abs(Number(input.value));
    input.setAttribute('aria-invalid', 'false');
  }
  const assist = mode?.getAttribute('aria-pressed') === 'true';
  const value = field.field === 'w' && assist && Number(input.value) > 0 ? '-' + input.value : input.value;
  model.updateSet(state, exerciseIndex, setIndex, field.field, value, undefined, assist);
  const current = exercise.sets[setIndex];
  if (mode) {
    if (field.field === 'r' && weight.value === '' && current.w !== '') weight.value = Math.abs(Number(current.w));
    weight.placeholder = assist ? (!model.entered(current) && exercise.assistKg || 'kg') : '自重';
  }
  persist(); updateSummary();
  element('summary-' + exerciseIndex).textContent = exerciseSummary(exercise);
  const rows = element('rows-' + exerciseIndex);
  const count = visibleSetCount(exercise);
  if (rows.children.length < count) rows.insertAdjacentHTML('beforeend', setRow(exercise, exerciseIndex, count - 1));
  if (rows.children.length > count) rows.lastElementChild.remove();
  rows.children[setIndex].querySelector('.remove').disabled = false;
  const next = rows.children[setIndex + 1];
  if (next) next.querySelector('.repeat-weight').disabled = !model.numeric(exercise.sets[setIndex].w);
  element('time-' + exerciseIndex + '-' + setIndex).innerHTML = setInfo(exercise, exercise.sets[setIndex]);
});
element('exercises').addEventListener('change', event => {
  if (event.target.dataset.bodyweight !== undefined) {
    const exercise = state.exercises[Number(event.target.dataset.bodyweight)];
    if (!event.target.checked && exercise.sets.some(set => Number(set.w) < 0)) {
      event.target.checked = true;
      alert('補助重量を入力したセットがあります。先に補助重量を変更してください。');
      return;
    }
    exercise.bodyweight = event.target.checked;
    if (!exercise.bodyweight) delete exercise.assistKg;
    exercise.sets.forEach(set => {
      if (model.validSet(exercise, set) && !set.recordedAt) set.recordedAt = new Date().toISOString();
    });
    persist(); renderExercises(); updateSummary();
  }
});
element('exercises').addEventListener('toggle', event => {
  if (!event.target.matches('details.exercise') || !event.target.isConnected) return;
  const i = Number(event.target.dataset.exercise);
  const exercise = state.exercises[i];
  if (!exercise) return;
  if (event.target.open) {
    openedExercise = exercise.name;
    if (!event.target.querySelector('.exercise-content')) {
      event.target.insertAdjacentHTML('beforeend', exerciseContent(exercise, i));
    }
  } else if (openedExercise === exercise.name) openedExercise = null;
}, true);
element('date').onchange = event => changeDate(event.target.value);
function bindDateArrow(button, offset, move = step => changeDate(model.shiftDate(state.date, step))) {
  button.addEventListener('click', () => move(offset));
  let start = null;
  // Cancel iOS's default tap gesture before it can become a double-tap zoom.
  button.addEventListener('touchstart', event => {
    start = null;
    if (event.touches.length !== 1 || !event.cancelable) return;
    event.preventDefault();
    start = event.changedTouches[0];
  }, { passive: false });
  button.addEventListener('touchmove', event => {
    const touch = event.touches[0];
    if (start && (event.touches.length !== 1 || Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) > 12)) start = null;
  }, { passive: true });
  button.addEventListener('touchcancel', () => { start = null; });
  button.addEventListener('touchend', event => {
    const touch = event.changedTouches[0];
    const isTap = start && start.identifier === touch.identifier && !event.touches.length;
    start = null;
    if (!isTap) return;
    event.preventDefault();
    if (document.elementFromPoint(touch.clientX, touch.clientY) === button) button.click();
  }, { passive: false });
}
bindDateArrow(element('prevDate'), -1);
bindDateArrow(element('nextDate'), 1);
element('today').onclick = () => changeDate(model.dateKey());
element('customExerciseForm').onsubmit = event => { event.preventDefault(); addExercise(element('exerciseName').value, element('customBodyweight').checked, element('customAssist').value); };
element('addExercise').onclick = openPicker;
element('closePicker').onclick = () => element('picker').close();
window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === TrainingCloud.metaKey || event.key === null) {
    storageBlocked = true;
    cloud?.stop();
    element('saveStatus').textContent = '保存を停止しています';
    element('warning').hidden = false;
    element('warning').textContent = '別のタブでデータが変更されました。上書きを防ぐため保存を停止しています。未保存の入力を控えてから再読み込みしてください。';
  }
});
element('exercises').addEventListener('focusout', () => {
  setTimeout(() => { if (!element('exercises').contains(document.activeElement)) cloud?.refresh(); }, 0);
});

function applyCloudItems(rows) {
  if (storageBlocked) throw Error('Local storage is blocked');
  // Stage a pull without touching live data until the single storage write succeeds.
  let updated = { ...data, drafts: { ...data.drafts, [state.id]: model.clone(state) } };
  const menu = rows.find(row => row.item_key === 'menus');
  if (menu) {
    if (menu.deleted) throw Error('Menu settings cannot be deleted');
    updated = model.applyMenus(updated, menu.payload);
    updated.menusEdited = true;
  }
  const history = new Map(updated.history.map(record => [record.id, record]));
  let today, checkRotation = false;
  for (const row of rows) {
    if (row === menu) continue;
    const id = row.item_key.slice(7);
    if (row.deleted) {
      history.delete(id);
      delete updated.drafts[id];
      continue;
    }
    const previous = updated.drafts[id] || history.get(id) || {};
    const record = { ...previous, ...model.clone(row.payload), draftUpdated: row.updated_at };
    for (const key of ['rotation', 'cycleStep', 'menuLabel']) {
      if (!(key in row.payload)) delete record[key];
    }
    updated.drafts[id] = record;
    history.delete(id);
    const [completed] = model.syncRecord([], record, row.updated_at);
    if (completed) history.set(id, completed);
    if (!id.startsWith('csv:')) {
      if (record.date === state.date && (!state.manualMode || record.mode === state.mode)) today ??= record;
      if (record.date < state.date) checkRotation = true;
    }
  }
  updated.history = [...history.values()];
  let nextState = updated.drafts[state.id] || model.fresh(updated.history, state.date, state.mode, updated.menus);
  if (!nextState.exercises.some(exercise => exercise.sets.some(model.entered))) {
    if (today) nextState = today;
    else if (!state.manualMode && checkRotation) {
      const suggested = model.fresh(updated.history, state.date, undefined, updated.menus);
      if (suggested.mode !== nextState.mode || suggested.cycleStep !== nextState.cycleStep) nextState = {...suggested, id: nextState.id};
    }
  }
  updated.drafts[nextState.id] = model.clone(nextState);
  updated.currentId = nextState.id;
  localStorage.setItem(storageKey, JSON.stringify(updated));
  data = updated;
  state = model.clone(nextState);
  if (!menuDirty) menuDraft = editableMenus(data.menus);
  renderRecord();
  if (!element('history').hidden) renderHistory();
  if (!element('settings').hidden && !menuDirty) renderMenus();
}

// Edits are persisted synchronously on input. A page transition is not an edit.
window.addEventListener('pageshow', event => {
  if (event.persisted) changeDate(model.dateKey());
});
if (needsMigration) persist(false);
renderRecord();
const measurements = createMeasurements({ element, model, displayDate, bindDateArrow });
// Keep the import panel out of startup, including its history and draft queries.
function lazyImports() {
  const panel = element('csvImport'), status = element('csvLoading');
  let api, loading = false, args = [null], latest;
  panel.addEventListener('toggle', () => {
    if (!panel.open || loading) return;
    if (api) { api.refresh(latest); return; }
    loading = true;
    status.hidden = false;
    status.textContent = '読み込み中…';
    const script = document.createElement('script');
    script.src = 'csv-import.js?v=20261220-direct';
    script.onload = () => {
      api = createCSVImport({ element, escapeHTML });
      api.setUser(...args);
      api.refresh(latest);
      loading = false;
      status.hidden = true;
      element('csvTools').hidden = false;
    };
    script.onerror = () => {
      loading = false;
      script.remove();
      status.textContent = '読み込めませんでした。通信状態を確認し、この項目を開き直してください。';
    };
    document.head.append(script);
  });
  return {
    setUser(...next) {
      if (args[0] !== next[0]) latest = null;
      args = next;
      api?.setUser(...next);
    },
    refresh(base) {
      if (!args[0]) return;
      latest = base;
      if (panel.open) api?.refresh(base);
    },
  };
}
const imports = lazyImports();
const transfer = MenuTransfer.create({
  el:element, model, save:saveMenus, sync:()=>cloud.sync(),
  state:()=>{
    const source=cloud?.menuSource;
    return source && !menuDirty ? {...source, menus:data.menus} : null;
  },
});
cloud = TrainingCloud.create({
  transfer, imports,
  measurements,
  config: TrainingCloudConfig,
  model,
  read: base => TrainingSync.itemsFromData(data, base, model, TrainingConfig.menus),
  applyBatch: applyCloudItems,
  canApply: row => !(row.item_key === 'menus' && menuDirty) && !element('exercises').contains(document.activeElement),
  blocked: () => storageBlocked,
});
// Give the local record a paint before parsing the sync cache and loading auth.
if (!storageBlocked) requestAnimationFrame(() => setTimeout(() => { void cloud.start(); }, 0));
