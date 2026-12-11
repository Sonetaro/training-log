const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../model.js');
const config = require('../config.js');
const sync = require('../sync.js');

test('completed sessions rotate chest, B, legs, B across rest days and reloads', () => {
  let history = [];
  for (let i = 0; i < 8; i++) {
    const date = model.shiftDate('2026-12-10', i * 3);
    const record = model.fresh(history, date);
    assert.equal(record.mode, ['A', 'B', 'C', 'B'][i % 4]);
    assert.equal(record.cycleStep, i % 4);
    model.updateSet(record, 0, 0, 'w', '20');
    model.updateSet(record, 0, 0, 'r', '8');
    const remote = sync.recordPayload(record, model);
    assert.equal(remote.cycleStep, i % 4);
    history = JSON.parse(JSON.stringify(model.syncRecord(history, remote)));
  }
  assert.equal(model.fresh(history, '2026-12-11').mode, 'B');
  assert.equal(model.fresh([], '2026-12-10', 'B').cycleStep, 1);
  assert.equal(model.fresh(history.slice(0, 3), '2027-01-01', 'B').cycleStep, 3);
});

test('legacy records and unfinished drafts do not advance the new program', () => {
  const old = {id:'legacy', date:'2026-10-24', mode:'A', exercises:[{name:'スクワット',bodyweight:false,sets:[{w:'60',r:'5'}]}]};
  assert.ok(model.isRecord(old));
  assert.equal(model.recordLabel(old), 'A');
  assert.equal(model.fresh([old], '2026-12-10').cycleStep, 0);
  const blank = model.fresh([], '2026-12-09', 'C');
  assert.equal(model.fresh([blank], '2026-12-10').cycleStep, 0);
  assert.equal(model.isRecord({...blank,cycleStep:3}), false);
});

test('menu upgrade preserves entered records and refreshes only blank drafts', () => {
  const data = model.empty();
  data.menus = {A:{label:'old A',exercises:[['old',3]]},B:{label:'old B',exercises:[['old B',3]]}};
  const blank = model.fresh([], '2026-12-10', 'A', data.menus);
  delete blank.cycleStep;
  const entered = {...model.clone(blank),id:'entered'};
  entered.exercises[0].sets[0] = {w:'50',r:'5',recordedAt:'2026-12-10T01:00:00Z'};
  data.drafts = {[blank.id]:blank,entered};
  data.history = [model.clone(entered)];
  const upgraded = model.upgradeMenus(data);
  assert.deepEqual(upgraded.history, data.history);
  assert.deepEqual(upgraded.drafts.entered, entered);
  assert.equal(upgraded.drafts[blank.id].exercises[0].name, 'ベンチプレス');
  assert.equal(upgraded.drafts[blank.id].cycleStep, 0);
  assert.equal(upgraded.menus.C.label,'A脚メイン');
  assert.ok(model.validateData(upgraded));
  assert.equal(model.validMenus({...config.menus,C:null}),false);
});

test('moving default exercises preserves entered drafts, history and customized menus', () => {
  const data = model.empty();
  data.menus = model.clone(config.menus);
  data.menus.A.exercises.at(-1)[0] = 'ブルガリアンスクワット（軽め）';
  data.menus.A.exercises.splice(1, 0, ['ダンベルプレス', 3]);
  data.menus.C.exercises[2] = ['ベンチプレス（軽め）', 2];
  const blank = model.fresh([], '2026-12-12', 'C', data.menus);
  const entered = model.fresh([], '2026-12-11', 'A', data.menus);
  model.updateSet(entered, 1, 0, 'w', '20');
  model.updateSet(entered, 1, 0, 'r', '8');
  data.drafts = {blank, entered};
  data.history = model.syncRecord([], entered);
  const upgraded = model.upgradeMenus(data);
  assert.deepEqual(upgraded.menus, config.menus);
  assert.equal(upgraded.drafts.blank.exercises[2].name, 'ダンベルプレス');
  assert.equal(upgraded.drafts.blank.exercises[2].sets.length, 3);
  assert.deepEqual(upgraded.drafts.entered, entered);
  assert.deepEqual(upgraded.history, data.history);
  assert.deepEqual(model.upgradeMenus(upgraded), upgraded);
  assert.deepEqual(model.upgradeMenus({...data, menusEdited:true}).menus, data.menus);
  data.menus.A.exercises[0][1] = 5;
  assert.deepEqual(model.upgradeMenus(data), data);
});

test('old chin-up and dip names remain available as previous sets, light bench stays separate', () => {
  const prior = {id:'old',date:'2026-10-24',mode:'B',exercises:[{name:'チンニング（懸垂）',bodyweight:true,sets:[{w:'',r:'10'}]},{name:'ベンチプレス',bodyweight:false,sets:[{w:'60',r:'5'}]}]};
  const current = model.fresh([], '2026-12-10');
  assert.equal(model.previous([prior], current, 'チンニング').sets[0].r, '10');
  assert.equal(model.previous([prior], current, 'ベンチプレス（軽め）'), null);
  assert.equal(model.isBodyweight({name:'ディップス'}),true);
});

test('personal rotations survive sync, rest days, manual extras and deleted menus', () => {
  const extra = 'M' + 'a'.repeat(32);
  const menus = { ...config.menus, [extra]: { label: '腕', exercises: [['カール', 2]] }, rotation: [extra,'A',extra,'B'] };
  assert.ok(model.validMenus(menus));
  let history = [];
  for (let i = 0; i < 5; i++) {
    const date = model.shiftDate('2026-12-01', i * 2);
    const session = model.fresh(history, date, undefined, menus);
    assert.equal(session.mode, [extra,'A',extra,'B',extra][i]);
    model.updateSet(session, 0, 0, 'w', '10');
    model.updateSet(session, 0, 0, 'r', '8');
    const saved = sync.recordPayload(session, model);
    assert.ok(model.isRecord(saved));
    history.push(saved);
  }
  const manual = model.fresh(history, '2026-12-10', 'C', menus);
  model.updateSet(manual, 0, 0, 'w', '20');
  model.updateSet(manual, 0, 0, 'r', '5');
  history.push(manual);
  assert.equal(model.fresh(history, '2026-12-11', undefined, menus).mode, 'A');
  const single = {B: config.menus.B, rotation:['B']};
  const blank = model.fresh(history, '2026-12-12', undefined, menus);
  const updated = model.applyMenus({...model.empty(),menus,history,drafts:{[blank.id]:blank}},single);
  assert.deepEqual(updated.history, history);
  assert.equal(updated.drafts[blank.id].mode, 'B');
  assert.equal(model.recordLabel(history[0], single), '腕');
  assert.deepEqual(model.upgradeMenus(updated).menus, single);
  assert.ok(model.validateData(updated));
  assert.equal(model.validMenus({...single,rotation:['A']}), false);
});
