const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../model.js');
const sync = require('../sync.js');
const review = require('../review.js');
const config = require('../config.js');
const menu = { B: {label:'背中', exercises:[['チンニング', 2, true, 20]]}, rotation:['B'] };

test('assistance defaults only when reps start, with no phantom drafts or weight volume', () => {
  const day = model.fresh([], '2026-12-17', 'B', menu);
  const exercise = day.exercises[0];
  assert.ok(model.validMenus(menu));
  assert.ok(model.assisted(exercise, exercise.sets[0]));
  assert.equal(exercise.sets.some(model.entered), false);
  const data = {...model.empty(), menus:menu, drafts:{[day.id]:day}};
  assert.deepEqual(Object.keys(sync.itemsFromData(data, {}, model, menu)),[]);
  model.updateSet(day,0,0,'r','8');
  assert.equal(exercise.sets[0].w,'-20');
  assert.equal(model.weightText(exercise,exercise.sets[0]),'補助20 kg');
  assert.ok(exercise.sets[0].recordedAt);
  model.updateSet(day,0,1,'w','-12.5');
  model.updateSet(day,0,1,'r','5');
  assert.equal(model.volume(exercise),0);
  model.updateSet(day,0,2,'r','7');
  assert.equal(exercise.sets[2].w,'-20');
  model.updateSet(day,0,3,'w','5');
  model.updateSet(day,0,3,'r','4');
  model.updateSet(day,0,4,'r','6',undefined,false);
  assert.equal(model.weightText(exercise,exercise.sets[4]),'自重');
  assert.equal(model.countSets(day),5);
  assert.equal(model.volume(exercise),20);
  const synced = sync.recordPayload(day,model);
  assert.ok(model.isRecord(synced));
  assert.equal(synced.exercises[0].assistKg,20);
  const history = model.syncRecord([],synced);
  const previous = model.previous(history,{date:'2026-12-18'},'懸垂');
  assert.deepEqual(previous.sets.map(set=>model.weightText(previous,set)),['補助20 kg','補助12.5 kg','補助20 kg','+5 kg','自重']);
  assert.ok(model.validateData({...data,history}));
  const updated = model.applyMenus({...data,history},config.menus);
  assert.deepEqual(updated.history,history);
  assert.deepEqual(updated.drafts[day.id],day);
});

test('regular chin-ups, legacy signed sets and added weights remain distinct',()=>{
  const day=model.fresh([], '2026-12-17','B');
  const exercise=day.exercises[0];
  model.updateSet(day,0,0,'r','9');
  model.updateSet(day,0,1,'w','-10');
  model.updateSet(day,0,1,'r','6');
  assert.equal(model.weightText(exercise,exercise.sets[0]),'自重');
  assert.equal(model.weightText(exercise,exercise.sets[1]),'補助10 kg');
  assert.equal(model.volume(exercise),0);
  for(const [bw,kg] of [[false,15],[true,-10],[true,'20'],[true,0],[true,Infinity]]) {
    assert.equal(model.validMenus({B:{label:'B',exercises:[['x',1,bw,kg]]},rotation:['B']}),false);
  }
  const set={date:day.date,exercise:exercise.name,set:1,bodyweight:true,reps:8};
  const text=review.report([{...set,kg:-20},{...set,kg:5},{...set,assistance_kg:12.5},set],day.date,day.date);
  assert.match(text,/補助20kg × 8回/);
  assert.match(text,/補助12.5kg × 8回/);
  assert.match(text,/自重 \+5kg × 8回/);
  assert.match(text,/自重 × 8回/);
});
