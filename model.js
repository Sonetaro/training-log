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
  const sortHistory = history => [...history].sort((left, right) => right.date.localeCompare(left.date) || String(right.updated || '').localeCompare(String(left.updated || '')));
  const displayName = name => name === 'ブルガリアンスクワット（軽め）' ? 'ブルガリアンスクワット' : name;
  const exerciseKey = name => ['チンニング', '懸垂', 'チンニング（懸垂）'].includes(name) ? 'チンニング' : ['ディップ', 'ディップス'].includes(name) ? 'ディップス' : displayName(name);
  const previous = (history, record, name) => {
    for (const prior of sortHistory(history)) {
      if (prior.id === record.id || prior.date >= record.date) continue;
      const exercise = prior.exercises.find(item => exerciseKey(item.name) === exerciseKey(name));
      const sets = exercise?.sets.filter(set => validSet(exercise, set));
      if (sets?.length) return { date: prior.date, sets, bodyweight: isBodyweight(exercise) };
    }
    return null;
  };
  const recommendations = (history, record, menus = configuration.menus) => {
    const frequency = new Map();
    for (const prior of history.filter(item => item.date < record.date)) {
      for (const name of new Set(prior.exercises.filter(exercise => exercise.sets.some(set => validSet(exercise, set))).map(exercise => exercise.name))) {
        frequency.set(name, (frequency.get(name) || 0) + 1);
      }
    }
    const preferred = menus[record.mode].exercises.map(([name]) => name);
    const names = [...new Set([...preferred, ...frequency.keys(), ...Object.values(menus).flatMap(menu => menu.exercises).map(([name]) => name), ...bodyweightNames.slice(0, 4)])];
    return names.filter(name => !record.exercises.some(exercise => exercise.name === name)).sort((left, right) => Number(preferred.includes(right)) - Number(preferred.includes(left)) || (frequency.get(right) || 0) - (frequency.get(left) || 0)).map(name => ({ name, frequency: frequency.get(name) || 0 }));
  };
  const nextCycleStep = (history, date) => {
    const last = sortHistory(history).find(record => record.date <= date && Number.isInteger(record.cycleStep) && configuration.cycle[record.cycleStep] === record.mode && countSets(record) > 0);
    return last ? (last.cycleStep + 1) % configuration.cycle.length : 0;
  };
  const fresh = (history, date = dateKey(), mode, menus = configuration.menus) => {
    const next = nextCycleStep(history, date);
    const cycleStep = mode ? [0, 1, 2, 3].map(offset => (next + offset) % 4).find(step => configuration.cycle[step] === mode) : next;
    mode ??= configuration.cycle[cycleStep];
    return { id: uid(), date, mode, cycleStep, bw: '', intensity: '', mood: '', note: '', exercises: (menus[mode] || configuration.menus[mode]).exercises.map(([name, count, bodyweight]) => ({ name, bodyweight: bodyweight ?? bodyweightNames.includes(name), sets: Array.from({ length: count }, blankSet) })) };
  };

  const validMenus = menus => !!menus && ['A', 'B', ...(menus.C !== undefined ? ['C'] : [])].every(mode => {
    const menu = menus[mode];
    return menu && typeof menu.label === 'string' && menu.label.trim().length > 0 && menu.label.length <= 80 &&
      Array.isArray(menu.exercises) && menu.exercises.length > 0 && menu.exercises.length <= 30 &&
      menu.exercises.every(item => Array.isArray(item) && typeof item[0] === 'string' && item[0].trim().length > 0 && item[0].length <= 80 &&
        Number.isInteger(item[1]) && item[1] >= 1 && item[1] <= 30 && (item[2] === undefined || typeof item[2] === 'boolean')) &&
      new Set(menu.exercises.map(([name]) => name.trim())).size === menu.exercises.length;
  });
  const applyMenus = (data, menus) => {
    if (!validMenus(menus)) throw Error('Invalid menus');
    const next = clone(data);
    next.menus = { ...clone(menus), C: clone(menus.C || configuration.menus.C) };
    for (const draft of Object.values(next.drafts)) {
      if (draft.exercises.some(exercise => exercise.sets.some(entered)) || next.history.some(record => record.id === draft.id)) continue;
      const replacement = fresh(next.history, draft.date, draft.mode, next.menus);
      draft.exercises = replacement.exercises;
      draft.cycleStep ??= replacement.cycleStep;
    }
    return next;
  };

  const upgradeMenus = data => {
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
  const recordLabel = (record, menus = configuration.menus) => record.cycleStep === undefined && record.mode !== 'C' ? record.mode : (menus[record.mode] || configuration.menus[record.mode]).label;

  const updateSet = (record, exerciseIndex, setIndex, field, value, now = new Date().toISOString()) => {
    if (!['w', 'r'].includes(field) || !Number.isInteger(setIndex) || setIndex < 0) return;
    const exercise = record.exercises[exerciseIndex];
    if (!exercise) return;
    while (exercise.sets.length <= setIndex) exercise.sets.push(blankSet());
    if (String(exercise.sets[setIndex][field]) === String(value)) return;
    exercise.sets[setIndex] = { ...exercise.sets[setIndex], [field]: value, done: false };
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
  const isRecord = record => !!record && typeof record.id === 'string' && validDate(record.date) && ['A', 'B', 'C'].includes(record.mode) && (record.cycleStep === undefined || Number.isInteger(record.cycleStep) && configuration.cycle[record.cycleStep] === record.mode) && Array.isArray(record.exercises) && record.exercises.every(exercise => exercise && typeof exercise.name === 'string' && typeof (exercise.bodyweight ?? false) === 'boolean' && Array.isArray(exercise.sets) && exercise.sets.every(set => set && (set.w === '' || numeric(set.w)) && (set.r === '' || numeric(set.r))));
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
  return { displayName, templates, blankSet, uid, clone, dateKey, validDate, shiftDate, isBodyweight, entered, numeric, validSet, volume, countSets, syncRecord, sortHistory, previous, recommendations, fresh, nextCycleStep, validMenus, applyMenus, upgradeMenus, recordLabel, updateSet, elapsedMs, stopTimer, startTimer, formatTime, bodyMetrics, isRecord, empty, migrate, validateData };
})();

if (typeof module !== 'undefined') module.exports = TrainingModel;
