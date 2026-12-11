'use strict';

const model = TrainingModel;
const element = id => document.getElementById(id);
const storageKey = 'ab-training-data-v2';
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
let storageBlocked = false;
let cloud;
let menuDirty = false;
let data;
try {
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    data = JSON.parse(saved);
    if (!model.validateData(data)) throw Error('保存データの形式を確認できません');
  } else {
    data = model.migrate(JSON.parse(localStorage.getItem('ab-training-log-v1') || '[]'), JSON.parse(localStorage.getItem('ab-training-draft-v1') || 'null'));
  }
} catch (error) {
  data = model.empty();
  storageBlocked = true;
  element('warning').hidden = false;
  element('warning').textContent = '保存データを読み込めませんでした。元のデータを保護するため上書きを停止しています。このページを開いたまま、チャットで状況を伝えてください。';
}
data.menus ??= model.clone(TrainingConfig.menus);
data = model.upgradeMenus(data);
let menuDraft = model.clone(data.menus);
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
  const bodyweight = model.isBodyweight(exercise);
  const weight = bodyweight && Number(set.w || 0) === 0 ? '自重' : (bodyweight && Number(set.w) > 0 ? '+' : '') + set.w + ' kg';
  return weight + ' × ' + set.r + '回';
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
  return `<div class="set-entry"><div class="setgrid"><span>${j + 1}</span>
    <button class="repeat-weight" data-repeat="${i},${j}" aria-label="${label} 前のセットの重量をコピー" title="前の重量をコピー" ${model.numeric(previousWeight) ? '' : 'disabled'}>↑</button>
    <input type="number" inputmode="decimal" step="any" ${bodyweight ? '' : 'min="0"'} aria-label="${label} 重量" data-exercise="${i}" data-set="${j}" data-field="w" placeholder="${bodyweight ? '自重' : 'kg'}" value="${escapeHTML(set.w)}">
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

function renderExercises() {
  element('exercises').innerHTML = state.exercises.map((exercise, i) => {
    const prior = model.previous(data.history, state, exercise.name);
    const previous = prior ? '前回 ' + displayDate(prior.date) + '<br>' + prior.sets.map(set =>
      '<span>' + escapeHTML(setText({ ...exercise, bodyweight: prior.bodyweight }, set)) + '</span>').join(' / ') : '前回の記録なし';
    const rows = Array.from({length: visibleSetCount(exercise)}, (_, j) => setRow(exercise, i, j)).join('');
    return `<details class="exercise" data-exercise="${i}" ${openedExercise === exercise.name ? 'open' : ''}>
      <summary><h3 class="exercise-title">${escapeHTML(model.displayName(exercise.name))}</h3><span class="exercise-summary" id="summary-${i}">${escapeHTML(exerciseSummary(exercise))}</span></summary>
      <div class="exercise-content"><p class="previous">${previous}</p>
      <div class="setgrid set-heading"><span>組</span><span></span><span>${model.isBodyweight(exercise) ? '加重 kg' : '重量 kg'}</span><span>回数</span><span></span></div>
      <div id="rows-${i}">${rows}</div>
      <details class="exercise-options"><summary>種目の設定</summary><label class="checkbox"><input type="checkbox" data-bodyweight="${i}" ${model.isBodyweight(exercise) ? 'checked' : ''}>自重種目（重量なしで記録）</label>
      <button class="text-button danger" data-delete-exercise="${i}">種目を削除</button></details></div></details>`;
  }).join('') || '<p class="muted">種目を追加して記録を始めましょう。</p>';
}

function renderRecord() {
  element('date').value = state.date;
  element('dateLabel').textContent = displayDate(state.date);
  document.querySelectorAll('[data-mode]').forEach(button => {
    button.classList.toggle('active', button.dataset.mode === state.mode);
    button.setAttribute('aria-pressed', button.dataset.mode === state.mode);
    button.title = data.menus[button.dataset.mode].label;
    button.textContent = data.menus[button.dataset.mode].label;
  });
  renderExercises();
  updateSummary();
}

function setTab(tab) {
  for (const name of ['record', 'history', 'settings']) element(name).hidden = name !== tab;
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (tab === 'history') renderHistory();
  if (tab === 'settings') renderMenus();
  window.scrollTo(0, 0);
}

function recordForDate(date) {
  const drafts = Object.values(data.drafts).filter(record => record.date === date)
    .sort((left, right) => String(right.draftUpdated || '').localeCompare(String(left.draftUpdated || '')));
  const entered = drafts.find(record => record.exercises.some(exercise => exercise.sets.some(model.entered)));
  const existing = entered || model.sortHistory(data.history).find(record => record.date === date) || drafts[0];
  return existing ? model.clone(existing) : model.fresh(data.history, date, undefined, data.menus);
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
  element('picker').showModal();
}

function addExercise(name, bodyweight) {
  name = name.trim();
  if (!name || state.exercises.some(exercise => exercise.name === name)) { alert('種目名が空欄か、同じ種目がすでにあります。'); return; }
  const preset = [data.menus[state.mode], ...Object.values(data.menus)].flatMap(menu => menu.exercises).find(item => item[0] === name);
  state.exercises.push({ name, bodyweight: bodyweight ?? preset?.[2] ?? model.isBodyweight({ name }), sets: [model.blankSet()] });
  openedExercise = name;
  persist();
  renderExercises();
  element('picker').close();
}

function renderMenus() {
  element('menuSettings').innerHTML = Object.entries(menuDraft).map(([mode, menu]) =>
    '<section class="menu-group"><h3>' + escapeHTML(menu.label) + '</h3><label for="menu-label-' + mode + '">メニュー名</label><input id="menu-label-' + mode + '" data-menu-mode="' + mode + '" data-menu-field="label" value="' + escapeHTML(menu.label) + '" maxlength="80" required>' +
    '<div class="menu-heading"><span>種目</span><span>セット数</span><span></span></div>' +
    menu.exercises.map(([name, count, bodyweight], index) =>
      '<div class="menu-exercise"><div class="menu-fields"><input aria-label="' + mode + ' ' + (index + 1) + ' 種目名" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="name" value="' + escapeHTML(name) + '" maxlength="80" required><input type="number" inputmode="numeric" aria-label="' + mode + ' ' + (index + 1) + ' セット数" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="count" value="' + escapeHTML(count) + '" min="1" max="30" step="1" required><button type="button" class="remove" data-menu-remove="' + mode + ',' + index + '" aria-label="' + mode + ' ' + (index + 1) + ' 種目を削除">×</button></div><label class="checkbox"><input type="checkbox" data-menu-mode="' + mode + '" data-menu-index="' + index + '" data-menu-field="bodyweight"' + ((bodyweight ?? model.isBodyweight({ name })) ? ' checked' : '') + '>自重</label></div>'
    ).join('') + '<button type="button" class="text-button" data-menu-add="' + mode + '"' + (menu.exercises.length >= 30 ? ' disabled' : '') + '>＋ 種目を追加</button></section>'
  ).join('');
}

element('menuSettings').addEventListener('input', event => {
  const input = event.target, field = input.dataset;
  if (!field.menuField) return;
  const menu = menuDraft[field.menuMode];
  if (field.menuField === 'label') menu.label = input.value;
  else {
    const exercise = menu.exercises[Number(field.menuIndex)];
    if (field.menuField === 'name') {
      exercise[2] ??= model.isBodyweight({ name: exercise[0] });
      exercise[0] = input.value;
    }
    if (field.menuField === 'count') exercise[1] = input.value === '' ? '' : Number(input.value);
    if (field.menuField === 'bodyweight') exercise[2] = input.checked;
  }
  menuDirty = true;
  element('menuStatus').textContent = '変更はまだ保存されていません';
});

element('menuForm').onsubmit = event => {
  event.preventDefault();
  const menus = model.clone(menuDraft);
  for (const menu of Object.values(menus)) {
    menu.label = menu.label.trim();
    menu.exercises.forEach(exercise => { exercise[0] = exercise[0].trim(); });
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
  menuDraft = model.clone(data.menus);
  openedExercise = null;
  renderRecord();
  renderMenus();
  element('menuStatus').textContent = 'メニューを保存しました';
};
element('resetMenus').onclick = () => {
  if (!confirm('メニューの編集内容を初期設定に戻しますか？入力済みの記録はそのまま残ります。')) return;
  menuDraft = model.clone(TrainingConfig.menus);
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
    persist();
    const matching = Object.values(data.drafts).filter(record => record.date === state.date && record.mode === action.mode).at(-1);
    const saved = model.sortHistory(data.history).find(record => record.date === state.date && record.mode === action.mode);
    state = matching || saved ? model.clone(matching || saved) : model.fresh(data.history, state.date, action.mode, data.menus);
    openedExercise = null;
    persist(false); renderRecord();
  }
  if (action.repeat) {
    const [i, j] = action.repeat.split(',').map(Number);
    const weight = state.exercises[i].sets[j - 1]?.w;
    if (model.numeric(weight)) {
      const input = element('rows-' + i).querySelector('[data-set="' + j + '"][data-field="w"]');
      input.value = weight;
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
  model.updateSet(state, exerciseIndex, setIndex, field.field, input.value);
  persist(); updateSummary();
  element('summary-' + exerciseIndex).textContent = exerciseSummary(state.exercises[exerciseIndex]);
  const exercise = state.exercises[exerciseIndex];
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
    exercise.bodyweight = event.target.checked;
    exercise.sets.forEach(set => {
      if (model.validSet(exercise, set) && !set.recordedAt) set.recordedAt = new Date().toISOString();
    });
    persist(); renderExercises(); updateSummary();
  }
});
element('exercises').addEventListener('toggle', event => {
  if (!event.target.matches('details.exercise') || !event.target.isConnected) return;
  const name = state.exercises[Number(event.target.dataset.exercise)]?.name;
  if (event.target.open) openedExercise = name;
  else if (openedExercise === name) openedExercise = null;
}, true);
element('date').onchange = event => changeDate(event.target.value);
function bindDateArrow(button, offset) {
  button.addEventListener('click', () => changeDate(model.shiftDate(state.date, offset)));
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
element('customExerciseForm').onsubmit = event => { event.preventDefault(); addExercise(element('exerciseName').value, element('customBodyweight').checked); };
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

function applyCloudItem(row) {
  if (storageBlocked) throw Error('Local storage is blocked');
  let updated = model.clone(data);
  updated.drafts[state.id] = model.clone(state);
  if (row.item_key === 'menus') {
    if (row.deleted) throw Error('Menu settings cannot be deleted');
    updated = model.applyMenus(updated, row.payload);
    updated.menusEdited = true;
  } else {
    const id = row.item_key.slice(7);
    if (row.deleted) {
      updated.history = updated.history.filter(record => record.id !== id);
      delete updated.drafts[id];
    } else {
      const previous = updated.drafts[id] || updated.history.find(record => record.id === id) || {};
      const record = { ...previous, ...model.clone(row.payload), draftUpdated: row.updated_at };
      updated.drafts[id] = record;
      updated.history = model.syncRecord(updated.history, record, row.updated_at);
    }
  }
  let nextState = updated.drafts[state.id];
  if (!nextState) nextState = model.fresh(updated.history, state.date, state.mode, updated.menus);
  if (!state.exercises.some(exercise => exercise.sets.some(model.entered)) && !row.deleted && row.item_key.startsWith('record:') && row.payload.date === state.date && row.payload.mode === state.mode) nextState = updated.drafts[row.payload.id];
  updated.drafts[nextState.id] = model.clone(nextState);
  updated.currentId = nextState.id;
  localStorage.setItem(storageKey, JSON.stringify(updated));
  data = updated;
  state = model.clone(nextState);
  if (!menuDirty) menuDraft = model.clone(data.menus);
  renderRecord();
  if (!element('history').hidden) renderHistory();
  if (!element('settings').hidden && !menuDirty) renderMenus();
}

window.addEventListener('pagehide', () => persist(false));
window.addEventListener('pageshow', event => {
  if (event.persisted) changeDate(model.dateKey());
});
persist(false);
renderRecord();
cloud = TrainingCloud.create({
  config: TrainingCloudConfig,
  model,
  read: base => TrainingSync.itemsFromData(data, base, model, TrainingConfig.menus),
  apply: applyCloudItem,
  canApply: () => !element('exercises').contains(document.activeElement),
  blocked: () => storageBlocked,
});
if (!storageBlocked) void cloud.start();
