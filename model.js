'use strict';

const TrainingModel = (() => {
  const configuration = typeof TrainingConfig !== 'undefined' ? TrainingConfig : require('./config.js');
  const templates = Object.fromEntries(Object.entries(configuration.menus).map(([key, menu]) => [key, menu.exercises]));
  const bodyweightNames = configuration.bodyweightExercises;
  const blankSet = () => ({ w: '', r: '', done: false });
  const uid = () => globalThis.crypto.randomUUID();
  const clone = value => JSON.parse(JSON.stringify(value));
  const dateKey = (date = new Date()) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  const validDate = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T12:00:00`);
    return Number.isFinite(parsed.getTime()) && dateKey(parsed) === value;
  };
  const shiftDate = (value, offset) => {
    const date = new Date(`${value}T12:00:00`);
    date.setDate(date.getDate() + offset);
    return dateKey(date);
  };
  const isBodyweight = exercise => exercise.bodyweight ?? bodyweightNames.includes(exercise.name);
  const entered = set => set.w !== '' || set.r !== '' || set.done;
  const numeric = value => (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value));
  // Bodyweight w is signed in storage. The editor always shows the magnitude.
  const validAssist = kg => typeof kg === 'number' && Number.isFinite(kg) && kg > 0 && kg < 1000;
  const assisted = (exercise, set) => isBodyweight(exercise) && (Number(set.w) < 0 ||
    (set.w === '' && set.r === '' && validAssist(exercise.assistKg)));
  const weightText = (exercise, set) => {
    if (!isBodyweight(exercise)) return set.w + ' kg';
    if (Number(set.w) < 0) return '補助' + Math.abs(Number(set.w)) + ' kg';
    return Number(set.w) > 0 ? '+' + set.w + ' kg' : '自重';
  };
  const validSet = (exercise, set) => {
    if (!set || !numeric(set.r) || !Number.isInteger(Number(set.r)) || Number(set.r) <= 0) return false;
    if (set.w === '') return isBodyweight(exercise);
    return numeric(set.w) && (isBodyweight(exercise) || Number(set.w) >= 0);
  };
  const volume = exercise => exercise.sets.filter(set => validSet(exercise, set)).reduce((sum, set) => sum + Math.max(0, Number(set.w || 0)) * Number(set.r), 0);
  const countSets = record => record.exercises.reduce((sum, exercise) => sum + exercise.sets.filter(set => validSet(exercise, set)).length, 0);
  const syncRecord = (history, record, now = new Date().toISOString()) => {
    const exercises = record.exercises.map(exercise => ({
      ...exercise,
      sets: exercise.sets.filter(set => validSet(exercise, set)).map(set => ({ ...set, done: true })),
    })).filter(exercise => exercise.sets.length);
    const remaining = history.filter(item => item.id !== record.id);
    return exercises.length ? [...remaining, { ...clone(record), exercises, updated: now }] : remaining;
  };
  const newestFirst = (left, right) => right.date.localeCompare(left.date) ||
    String(right.updated || '').localeCompare(String(left.updated || ''));
  const sortHistory = history => [...history].sort(newestFirst);
  // Preserve the same order and tie-breaking as sortHistory().find() without sorting.
  function latest(history, matches) {
    let best;
    for (const record of history) {
      if ((!best || newestFirst(record, best) < 0) && matches(record)) best = record;
    }
    return best;
  }
  const displayName = name => name === 'ブルガリアンスクワット（軽め）' ? 'ブルガリアンスクワット' : name;
  const exerciseKey = name => ['チンニング', '懸垂', 'チンニング（懸垂）'].includes(name) ? 'チンニング' : ['ディップ', 'ディップス'].includes(name) ? 'ディップス' : displayName(name);
  const previous = (history, record, name) => {
    const key = exerciseKey(name);
    const findExercise = prior => prior.exercises.find(item => exerciseKey(item.name) === key);
    const prior = latest(history, candidate => {
      if (candidate.id === record.id || candidate.date >= record.date) return false;
      const exercise = findExercise(candidate);
      return exercise?.sets.some(set => validSet(exercise, set));
    });
    if (!prior) return null;
    const exercise = findExercise(prior);
    const sets = exercise.sets.filter(set => validSet(exercise, set));
    return { date: prior.date, sets, bodyweight: isBodyweight(exercise) };
  };
  const recommendations = (history, record, menus = configuration.menus) => {
    const frequency = new Map();
    for (const prior of history.filter(item => item.date < record.date)) {
      for (const name of new Set(prior.exercises.filter(exercise => exercise.sets.some(set => validSet(exercise, set))).map(exercise => exercise.name))) {
        frequency.set(name, (frequency.get(name) || 0) + 1);
      }
    }
    const preferred = menus[record.mode]?.exercises.map(([name]) => name) || [];
    const names = [...new Set([...preferred, ...frequency.keys(), ...menuIds(menus).flatMap(id => menus[id].exercises).map(([name]) => name), ...bodyweightNames.slice(0, 4)])];
    return names.filter(name => !record.exercises.some(exercise => exercise.name === name)).sort((left, right) => Number(preferred.includes(right)) - Number(preferred.includes(left)) || (frequency.get(right) || 0) - (frequency.get(left) || 0)).map(name => ({ name, frequency: frequency.get(name) || 0 }));
  };
  const maxMenus = 12;
  const maxSteps = 32;
  const menuIds = menus => Object.keys(menus).filter(id => id !== 'rotation').sort();
  const validId = id => typeof id === 'string' && /^(?:[ABC]|M[0-9a-f]{32})$/.test(id);
  const rotationOf = menus => menus.rotation || configuration.cycle;
  const validRotation = rotation => Array.isArray(rotation) && rotation.length >= 1 &&
    rotation.length <= maxSteps && rotation.every(validId);
  const sameRotation = (left, right) => left.length === right.length && left.every((id, i) => id === right[i]);
  const nextCycleStep = (history, date, menus = configuration.menus) => {
    const rotation = rotationOf(menus);
    const last = latest(history, record => record.date <= date &&
      Number.isInteger(record.cycleStep) && countSets(record) > 0);
    if (!last || !sameRotation(rotationOf(last), rotation)) return 0;
    return (last.cycleStep + 1) % rotation.length;
  };
  const fresh = (history, date = dateKey(), mode, menus = configuration.menus) => {
    const rotation = rotationOf(menus);
    const next = nextCycleStep(history, date, menus);
    mode = menus[mode] ? mode : rotation[next];
    const steps = rotation.map((_, offset) => (next + offset) % rotation.length);
    const cycleStep = steps.find(step => rotation[step] === mode);
    const menu = menus[mode] || configuration.menus[mode];
    return {
      id: uid(), date, mode, menuLabel: menu.label,
      ...(cycleStep === undefined ? {} : {cycleStep}),
      ...(menus.rotation ? {rotation: [...rotation]} : {}),
      bw: '', intensity: '', mood: '', note: '',
      exercises: menu.exercises.map(([name, count, bodyweight, assistKg]) => ({
        name, bodyweight: bodyweight ?? bodyweightNames.includes(name),
        ...(bodyweight && validAssist(assistKg) ? { assistKg } : {}),
        sets: Array.from({ length: count }, blankSet),
      })),
    };
  };

  const validMenus = menus => {
    if (!menus || typeof menus !== 'object' || Array.isArray(menus)) return false;
    const ids = menuIds(menus);
    if (!ids.length || ids.length > maxMenus || !ids.every(validId)) return false;
    if (menus.rotation !== undefined) {
      if (!validRotation(menus.rotation) || !menus.rotation.every(id => ids.includes(id))) return false;
    } else if (!menus.A || !menus.B || ids.some(id => !configuration.menus[id])) return false;
    return ids.every(mode => {
      const menu = menus[mode];
      return menu && typeof menu.label === 'string' && menu.label.trim().length > 0 && menu.label.length <= 80 &&
        Array.isArray(menu.exercises) && menu.exercises.length > 0 && menu.exercises.length <= 30 &&
        menu.exercises.every(item => Array.isArray(item) && typeof item[0] === 'string' && item[0].trim().length > 0 && item[0].length <= 80 &&
          Number.isInteger(item[1]) && item[1] >= 1 && item[1] <= 30 && (item[2] === undefined || typeof item[2] === 'boolean') &&
          item.length <= 4 && (item[3] === undefined || (item[2] === true && validAssist(item[3])))) &&
        new Set(menu.exercises.map(([name]) => name.trim())).size === menu.exercises.length;
    });
  };
  const applyMenus = (data, menus) => {
    if (!validMenus(menus)) throw Error('Invalid menus');
    const next = clone(data);
    next.menus = clone(menus);
    if (!menus.rotation && !menus.C) next.menus.C = clone(configuration.menus.C);
    for (const draft of Object.values(next.drafts)) {
      if (draft.exercises.some(exercise => exercise.sets.some(entered)) || next.history.some(record => record.id === draft.id)) continue;
      const keepMode = sameRotation(rotationOf(data.menus || configuration.menus), rotationOf(next.menus));
      const replacement = fresh(next.history, draft.date, keepMode ? draft.mode : undefined, next.menus);
      if (!keepMode || !next.menus[draft.mode]) delete draft.manualMode;
      delete draft.rotation;
      delete draft.cycleStep;
      Object.assign(draft, replacement, {id: draft.id});
    }
    return next;
  };

  const upgradeMenus = data => {
    if (data.menus?.rotation) return data;
    if (data.menus?.C) {
      // Upgrade untouched defaults only; cloud and customized menus keep their own revisions.
      const previousDefaults = {
        A: { label: 'A胸メイン', exercises: [['ベンチプレス', 4], ['ダンベルプレス', 3], ['ディップス', 3, true], ['ブルガリアンスクワット（軽め）', 2]] },
        B: { label: 'B', exercises: [['チンニング', 4, true], ['デッドリフト', 3], ['ダンベルアームカール', 2]] },
        C: { label: 'A脚メイン', exercises: [['スクワット', 3], ['サイドレイズ', 3], ['ベンチプレス（軽め）', 2]] },
      };
      const unchanged = !data.menusEdited && ['A', 'B', 'C'].every(mode =>
        data.menus[mode].label === previousDefaults[mode].label &&
        JSON.stringify(data.menus[mode].exercises) === JSON.stringify(previousDefaults[mode].exercises));
      if (unchanged) return applyMenus(data, configuration.menus);
      if (!data.menusEdited && data.menus.A.exercises.some(([name]) => displayName(name) !== name)) {
        const menus = clone(data.menus);
        menus.A.exercises.forEach(item => { item[0] = displayName(item[0]); });
        if (['A', 'B', 'C'].every(mode => menus[mode].label === configuration.menus[mode].label &&
          JSON.stringify(menus[mode].exercises) === JSON.stringify(configuration.menus[mode].exercises))) {
          return applyMenus(data, menus);
        }
      }
      return data;
    }
    const menus = data.menusEdited ? { ...clone(data.menus), C: clone(configuration.menus.C) } : configuration.menus;
    return applyMenus(data, menus);
  };
  const recordLabel = (record, menus = configuration.menus) => {
    if (record.menuLabel) return record.menuLabel;
    if (record.cycleStep === undefined && record.mode !== 'C') return record.mode;
    return (configuration.menus[record.mode] || menus[record.mode])?.label || record.mode;
  };

  const updateSet = (record, exerciseIndex, setIndex, field, value, now = new Date().toISOString(), usePreset = true) => {
    if (!['w', 'r'].includes(field) || !Number.isInteger(setIndex) || setIndex < 0) return;
    const exercise = record.exercises[exerciseIndex];
    if (!exercise) return;
    while (exercise.sets.length <= setIndex) exercise.sets.push(blankSet());
    if (String(exercise.sets[setIndex][field]) === String(value)) return;
    const prior = exercise.sets[setIndex];
    // Don't prefill blank drafts. Materialize the preset once when reps are entered.
    const preset = field === 'r' && usePreset && value !== '' && !entered(prior) && assisted(exercise, prior);
    exercise.sets[setIndex] = { ...prior, ...(preset ? { w: String(-exercise.assistKg) } : {}), [field]: value, done: false };
    const set = exercise.sets[setIndex];
    if (validSet(exercise, set)) set.recordedAt = now;
    else delete set.recordedAt;
  };
  const elapsedMs = (timer, now = Date.now()) => Math.max(0, timer?.elapsedMs || 0) + (timer?.startedAt != null ? Math.max(0, now - timer.startedAt) : 0);
  const stopTimer = (timers, date, now = Date.now()) => {
    if (!timers[date]) return;
    timers[date] = { elapsedMs: elapsedMs(timers[date], now), startedAt: null, updated: new Date(now).toISOString() };
  };
  const startTimer = (timers, date, now = Date.now()) => {
    for (const key of Object.keys(timers)) stopTimer(timers, key, now);
    timers[date] = { elapsedMs: elapsedMs(timers[date], now), startedAt: now, updated: new Date(now).toISOString() };
  };
  const formatTime = milliseconds => {
    const seconds = Math.floor(milliseconds / 1000);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
  };
  const bodyMetrics = (body, profile) => {
    const weight = Number(body?.weight), height = Number(profile?.height), age = Number(profile?.age), fat = Number(body?.bodyFat);
    const hasWeight = numeric(body?.weight) && weight > 0;
    const hasHeight = numeric(profile?.height) && height > 0;
    const hasFat = numeric(body?.bodyFat) && fat >= 0 && fat <= 100;
    return {
      bmi: hasWeight && hasHeight ? (weight / (height / 100) ** 2).toFixed(1) : null,
      fatMass: hasWeight && hasFat ? (weight * fat / 100).toFixed(1) : null,
      leanMass: hasWeight && hasFat ? (weight * (1 - fat / 100)).toFixed(1) : null,
      bmr: hasWeight && hasHeight && numeric(profile?.age) && age >= 18 && ['male', 'female'].includes(profile.sex) ? Math.round(10 * weight + 6.25 * height - 5 * age + (profile.sex === 'male' ? 5 : -161)) : null,
    };
  };
  const validPosition = record => {
    if (!validId(record.mode)) return false;
    if (record.menuLabel !== undefined && (typeof record.menuLabel !== 'string' || !record.menuLabel.trim() || record.menuLabel.length > 80)) return false;
    if (record.rotation !== undefined) {
      if (!validRotation(record.rotation)) return false;
    } else if (!configuration.menus[record.mode]) return false;
    return record.cycleStep === undefined ||
      Number.isInteger(record.cycleStep) && rotationOf(record)[record.cycleStep] === record.mode;
  };
  const isRecord = record => !!record && typeof record.id === 'string' && validDate(record.date) && validPosition(record) &&
    Array.isArray(record.exercises) && record.exercises.every(exercise => exercise && typeof exercise.name === 'string' && typeof (exercise.bodyweight ?? false) === 'boolean' &&
      (exercise.assistKg === undefined || (exercise.bodyweight === true && validAssist(exercise.assistKg))) &&
      Array.isArray(exercise.sets) && exercise.sets.every(set => set && (set.w === '' || numeric(set.w)) && (set.r === '' || numeric(set.r))));
  const empty = () => ({ version: 2, history: [], drafts: {}, currentId: null, bodyLogs: {}, profile: { height: '', age: '', sex: '' }, timers: {} });
  const migrate = (history, draft) => {
    const data = empty();
    data.history = Array.isArray(history) ? history.filter(isRecord) : [];
    for (const record of [...sortHistory(data.history)].reverse()) {
      if (numeric(record.bw) && Number(record.bw) > 0) data.bodyLogs[record.date] = { weight: record.bw, bodyFat: '', muscleMass: '', updated: record.updated || '' };
    }
    if (isRecord(draft)) { data.drafts[draft.id] = draft; data.currentId = draft.id; }
    return data;
  };
  const validateData = data => {
    if (!data || data.version !== 2 || !Array.isArray(data.history) || !data.history.every(isRecord)) return false;
    if (data.menus !== undefined && !validMenus(data.menus)) return false;
    if (!data.drafts || typeof data.drafts !== 'object' || Array.isArray(data.drafts) || !Object.entries(data.drafts).every(([key, record]) => isRecord(record) && key === record.id)) return false;
    if (!data.profile || !['', 'male', 'female'].includes(data.profile.sex)) return false;
    if (!['height', 'age'].every(key => data.profile[key] === '' || numeric(data.profile[key]) && Number(data.profile[key]) > 0)) return false;
    for (const [collection, keys] of [[data.bodyLogs, ['weight', 'bodyFat', 'muscleMass']], [data.timers, []]]) {
      if (!collection || typeof collection !== 'object' || Array.isArray(collection)) return false;
      if (!Object.entries(collection).every(([date, value]) => validDate(date) && value && keys.every(key => value[key] === '' || numeric(value[key]) && Number(value[key]) >= 0))) return false;
    }
    return Object.values(data.timers).every(timer => Number.isFinite(timer.elapsedMs) && timer.elapsedMs >= 0 && (timer.startedAt === null || Number.isFinite(timer.startedAt) && timer.startedAt >= 0));
  };
  return { validAssist, assisted, weightText, menuIds, rotationOf, maxMenus, maxSteps, displayName, templates, blankSet, uid, clone, dateKey, validDate, shiftDate, isBodyweight, entered, numeric, validSet, volume, countSets, syncRecord, sortHistory, latest, previous, recommendations, fresh, nextCycleStep, validMenus, applyMenus, upgradeMenus, recordLabel, updateSet, elapsedMs, stopTimer, startTimer, formatTime, bodyMetrics, isRecord, empty, migrate, validateData };
})();

if (typeof module !== 'undefined') module.exports = TrainingModel;
