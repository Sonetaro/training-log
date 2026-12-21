const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const model = require('../model.js');
const config = require('../config.js');
const sync = require('../sync.js');
const app = new vm.Script(fs.readFileSync(require.resolve('../app.js'), 'utf8'));

function start(raw = JSON.stringify({...model.empty(), menus: config.menus})) {
  const nodes = {}, frames = [], timers = [], scripts = [], writes = [], csv = [];
  const node = () => ({
    classList: {toggle(){}}, dataset: {}, hidden: true, setAttribute(){}, replaceChildren(){},
    listeners: {}, addEventListener(type, handler) { this.listeners[type] = handler; },
    contains: () => false, remove(){},
  });
  const el = id => nodes[id] ??= node();
  const result = {el, frames, timers, writes, scripts, csv, started: 0};
  app.runInNewContext({
    TrainingModel: model, TrainingConfig: config, TrainingCloudConfig: {}, TrainingSync: sync,
    document: {
      getElementById: el, addEventListener(){}, createElement: node, querySelectorAll: () => [],
      head: {append: script => scripts.push(script)},
    },
    window: node(), localStorage: {getItem: () => raw, setItem: (_, value) => writes.push(value)},
    TrainingCloud: {create(options) {
      result.cloud = options;
      return {start(){ result.started++; }, changed(){}};
    }},
    MenuTransfer: {create(){}}, createMeasurements(){},
    createCSVImport: () => ({setUser(user){csv.push(user);}, refresh(base){csv.push(base);}}),
    requestAnimationFrame: fn => frames.push(fn), setTimeout: fn => timers.push(fn),
  });
  return result;
}

test('returning launch shows today before cloud startup and builds inputs only on expansion', () => {
  const page = start();
  assert.equal(page.el('date').value, model.dateKey());
  const list = page.el('exercises');
  assert.match(list.innerHTML, /exercise-title/);
  assert.doesNotMatch(list.innerHTML, /data-field/);
  assert.equal(page.started, 0);
  page.frames.shift()();
  page.timers.shift()();
  assert.equal(page.started, 1);
  const content = [];
  const target = {
    isConnected: true, open: true, matches: () => true, dataset: {exercise: '0'},
    querySelector: () => content[0], insertAdjacentHTML: (_, html) => content.push(html),
  };
  list.listeners.toggle({target});
  list.listeners.toggle({target});
  assert.equal(content.length, 1);
  assert.match(content[0], /data-field="w"/);
  assert.equal(page.writes.length, 0);
});

test('a partially entered set persists immediately, survives a reload and a batch pull', () => {
  const page = start(), list = page.el('exercises');
  const row = {querySelector: () => ({})};
  page.el('rows-0').children = Array(4).fill(row);
  list.listeners.input({target: {
    dataset: {exercise:'0', set:'0', field:'w'}, value:'55', validity:{valid:true},
    setAttribute(){}, closest: () => ({querySelector: () => null}),
  }});
  const saved = JSON.parse(page.writes[0]);
  const reloaded = start(page.writes[0]);
  const cloud = reloaded.cloud;
  const key = 'record:' + saved.currentId;
  assert.equal(cloud.read({})[key].exercises[0].sets[0].w, '55');
  reloaded.el('exercises').contains = () => true;
  assert.equal(cloud.canApply({item_key: key}), false);
  reloaded.el('exercises').contains = () => false;
  const rows = [1,2,3].map(i => {
    const r = model.fresh([], model.shiftDate(model.dateKey(), -i), 'A', config.menus);
    Object.assign(r.exercises[0].sets[0], {w:'50', r:'8'});
    return {item_key:'record:' + r.id, payload:sync.recordPayload(r, model), updated_at:new Date().toISOString()};
  });
  cloud.applyBatch(rows);
  assert.equal(reloaded.writes.length, 1);
  assert.equal(JSON.parse(reloaded.writes[0]).history.length, 3);
  cloud.applyBatch([{item_key:rows[0].item_key, deleted:true}]);
  const result = JSON.parse(reloaded.writes[1]);
  assert.equal(result.history.length, 2);
  assert.equal(result.drafts[rows[0].payload.id], undefined);
  assert.equal(result.drafts[result.currentId].exercises[0].sets[0].w, '55');
  assert.ok(model.validateData(result));
});

test('CSV tools load on demand, retry on failure and use the latest session', () => {
  const {el, cloud, scripts, csv} = start();
  cloud.imports.setUser('a');
  cloud.imports.refresh({first:true});
  assert.equal(scripts.length, 0);
  const panel = el('csvImport');
  panel.open = true;
  panel.listeners.toggle();
  scripts[0].onerror();
  panel.listeners.toggle();
  cloud.imports.setUser('b');
  cloud.imports.refresh({second:true});
  scripts[1].onload();
  assert.deepEqual(csv, ['b', {second:true}]);
  assert.equal(el('csvTools').hidden, false);
});
