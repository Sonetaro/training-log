const test = require('node:test');
const assert = require('node:assert/strict');
const sync = require('../sync.js');
const model = require('../model.js');
const config = require('../config.js');
const cloud = require('../cloud.js');
const clone = sync.clone;

test('cloud settings remain inactive without a public key and reject secret keys', () => {
  assert.equal(cloud.configured({ url: '', publishableKey: '' }), false);
  assert.equal(cloud.configured({ url: 'https://test.supabase.co', publishableKey: 'sb_publishable_test' }), true);
  assert.equal(cloud.configured({ url: 'https://test.supabase.co', publishableKey: 'sb_secret_test' }), false);
  const key = role => 'eyJ.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.test';
  assert.equal(cloud.configured({ url: 'https://test.supabase.co', publishableKey: key('service_role') }), false);
  assert.equal(cloud.configured({ url: 'https://test.supabase.co', publishableKey: key('anon') }), true);
});

function backend() {
  const rows = new Map();
  let calls = 0;
  return {
    rows,
    get calls() { return calls; },
    async list() { return clone([...rows.values()]); },
    async put(user, key, payload, revision) {
      calls++;
      const current = rows.get(key);
      if ((current?.revision || 0) !== revision) return { ok: false, item: clone(current) };
      const item = { user_id: user, item_key: key, payload: clone(payload), deleted: payload === null, revision: revision + 1, updated_at: new Date().toISOString() };
      rows.set(key, item);
      return { ok: true, item: clone(item) };
    },
  };
}
function device(server, items = {}, meta = sync.blankMeta()) {
  const state = { items: clone(items), meta: clone(meta), statuses: [], backups: [] };
  const engine = new sync.Engine({
    project: 'https://test.supabase.co', meta, transport: server,
    read: () => clone(state.items),
    apply: row => { if (row.deleted) delete state.items[row.item_key]; else state.items[row.item_key] = clone(row.payload); },
    saveMeta: next => { state.meta = clone(next); },
    onStatus: status => state.statuses.push(status),
  });
  engine.bind('owner');
  return { state, engine };
}

test('existing records migrate with timestamps, custom menus, and without old body fields', () => {
  const data = model.empty();
  data.menus = clone(config.menus);
  const record = model.fresh([], '2026-12-08', 'A');
  const blank = model.fresh([], '2026-12-09', 'B');
  model.updateSet(record, 0, 0, 'w', '60');
  model.updateSet(record, 0, 0, 'r', '8', '2026-12-08T08:00:00Z');
  record.bw = 'private';
  record.note = 'private';
  data.drafts[record.id] = record;
  data.drafts[blank.id] = blank;
  const items = sync.itemsFromData(data, {}, model, config.menus);
  assert.equal(Object.keys(items).length, 1);
  const payload = items['record:' + record.id];
  assert.equal(payload.bw, undefined);
  assert.equal(payload.note, undefined);
  assert.equal(payload.exercises[0].sets[0].recordedAt, '2026-12-08T08:00:00Z');
  assert.equal(sync.validPayload('record:' + record.id, payload, model), true);
  data.menus.A.exercises[0][1] = 5;
  assert.equal(sync.itemsFromData(data, {}, model, config.menus).menus.A.exercises[0][1], 5);
});

test('uploads, reloads, pulls other records and synchronizes deletions', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  assert.equal(server.rows.get('a').revision, 1);
  const second = device(server);
  await second.engine.sync();
  assert.deepEqual(second.state.items.a, { reps: 8 });
  first.state.items.b = { reps: 10 };
  second.state.items.c = { reps: 12 };
  await first.engine.sync();
  await second.engine.sync();
  await first.engine.sync();
  assert.deepEqual(first.state.items, second.state.items);
  delete first.state.items.a;
  await first.engine.sync();
  await second.engine.sync();
  assert.equal(second.state.items.a, undefined);
  assert.equal(server.rows.get('a').deleted, true);
  const reloaded = device(server, second.state.items, second.state.meta);
  await reloaded.engine.sync();
  assert.equal(reloaded.state.statuses.at(-1), 'synced');
  assert.equal(reloaded.state.items.a, undefined);
});

test('offline edits survive reload and are sent on reconnect', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  first.state.items.a = { reps: 9 };
  const failing = { ...server, list: async () => { throw Error('offline'); } };
  const offline = device(failing, first.state.items, first.state.meta);
  await offline.engine.sync();
  assert.equal(offline.state.statuses.at(-1), 'error');
  assert.equal(offline.state.items.a.reps, 9);
  const reconnected = device(server, offline.state.items, offline.state.meta);
  await reconnected.engine.sync();
  assert.equal(server.rows.get('a').payload.reps, 9);
});

test('simultaneous edits require a choice, and retain a recovery copy', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  const second = device(server);
  await second.engine.sync();
  first.state.items.a.reps = 9;
  second.state.items.a.reps = 10;
  await first.engine.sync();
  await second.engine.sync();
  assert.equal(second.state.statuses.at(-1), 'conflict');
  assert.equal(second.state.items.a.reps, 10);
  assert.equal(server.rows.get('a').payload.reps, 9);
  await second.engine.resolve('a', 'local', value => second.state.backups.push(value));
  await second.engine.sync();
  assert.equal(server.rows.get('a').payload.reps, 10);
  assert.equal(second.state.backups[0].remote.payload.reps, 9);
});

test('remote choice and deletion do not silently resurrect an offline record', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  const second = device(server);
  await second.engine.sync();
  delete first.state.items.a;
  second.state.items.a.reps = 12;
  await first.engine.sync();
  await second.engine.sync();
  assert.equal(second.state.statuses.at(-1), 'conflict');
  assert.equal(server.rows.get('a').deleted, true);
  await second.engine.resolve('a', 'remote', value => second.state.backups.push(value));
  await second.engine.sync();
  assert.equal(second.state.items.a, undefined);
  assert.equal(second.state.backups[0].local.reps, 12);
});

test('typing while a request is in flight stays pending and is sent next', async () => {
  const server = backend();
  let release;
  let captured;
  const barrier = new Promise(resolve => { release = resolve; });
  const custom = { ...server, put: async (...args) => { captured = args; await barrier; return server.put(...args); } };
  const first = device(custom, { a: { reps: 8 } });
  const running = first.engine.sync();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(captured[2].reps, 8);
  first.state.items.a.reps = 9;
  release();
  await running;
  assert.equal(first.state.items.a.reps, 9);
  assert.equal(first.state.statuses.at(-1), 'pending');
  await first.engine.sync();
  assert.equal(server.rows.get('a').payload.reps, 9);
});

test('a lost response is acknowledged on retry without another write', async () => {
  const server = backend();
  const failing = { ...server, put: async (...args) => { await server.put(...args); throw Error('response lost'); } };
  const first = device(failing, { a: { reps: 8 } });
  await first.engine.sync();
  assert.equal(first.state.statuses.at(-1), 'error');
  const retry = device(server, first.state.items, first.state.meta);
  await retry.engine.sync();
  assert.equal(server.calls, 1);
  assert.equal(retry.state.statuses.at(-1), 'synced');
});

test('account/project switching is blocked and sign-out cancels incoming changes', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  assert.throws(() => first.engine.bind('someone-else'), /別のアカウント/);
  const wrongProject = { ...first.state.meta, project: 'https://other.supabase.co' };
  assert.throws(() => device(server, {}, wrongProject), /別のアカウント/);
  let release;
  const delayed = { ...server, list: () => new Promise(resolve => { release = () => resolve(clone([...server.rows.values()])); }) };
  const second = device(delayed);
  const running = second.engine.sync();
  second.engine.bind(null);
  release();
  await running;
  assert.deepEqual(second.state.items, {});
});

test('a compare-and-swap race is surfaced as a conflict', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  const racing = { ...server, put: async (...args) => { await server.put('owner', 'a', { reps: 11 }, 1); return server.put(...args); } };
  const second = device(racing, { a: { reps: 9 } }, first.state.meta);
  await second.engine.sync();
  assert.equal(second.state.statuses.at(-1), 'conflict');
  assert.equal(second.state.items.a.reps, 9);
  assert.equal(server.rows.get('a').payload.reps, 11);
});

test('incoming changes wait until editing finishes', async () => {
  const server = backend();
  const first = device(server, { a: { reps: 8 } });
  await first.engine.sync();
  const second = device(server);
  second.engine.canApply = () => false;
  await second.engine.sync();
  assert.deepEqual(second.state.items, {});
  assert.equal(second.state.statuses.at(-1), 'editing');
  second.engine.canApply = () => true;
  await second.engine.sync();
  assert.equal(second.state.items.a.reps, 8);
  assert.equal(second.state.statuses.at(-1), 'synced');
});

test('resume pages through revisions, loading only changed records including deletions', async () => {
  const rows = Array.from({length: 501}, (_, i) => ({
    item_key: 'record:' + String(i).padStart(3, '0'), revision: 1, user_id: 'u', deleted: false,
  }));
  const base = Object.fromEntries(rows.map(row => [row.item_key, clone(row)]));
  const requests = [];
  async function request(owner, path, options) {
    const q = new URL(path, 'https://test.invalid').searchParams;
    assert.equal(owner, 'u');
    assert.equal(q.get('user_id'), 'eq.u');
    assert.equal(options.cache, 'no-store');
    requests.push(q);
    const filter = q.get('item_key');
    const keys = filter.startsWith('in.') ? JSON.parse('[' + filter.slice(4,-1) + ']') : null;
    const page = rows.filter(row => keys ? keys.includes(row.item_key) : row.item_key > filter.slice(3))
      .slice(0, Number(q.get('limit')));
    return q.get('select') === 'item_key,revision' ? page.map(({item_key, revision}) => ({item_key, revision})) : page;
  }
  const check = (row, user) => { assert.equal(row.user_id, user); return row; };
  assert.deepEqual(await cloud.listChanges(request, 'u', base, check), []);
  assert.deepEqual(requests.map(q => q.get('select')), ['item_key,revision', 'item_key,revision']);
  assert.equal(requests[1].get('item_key'), 'gt.record:499');
  for (const row of rows.slice(-41)) row.revision++;
  rows.at(-1).deleted = true;
  delete base[rows[0].item_key];
  assert.deepEqual(await cloud.listChanges(request, 'u', base, check), [rows[0], ...rows.slice(-41)]);
  assert.deepEqual(requests.slice(4).map(q => q.get('limit')), ['40', '2']);
  assert.deepEqual(await cloud.listChanges(request, 'u', {}, check), rows);
});

test('incomplete, stale or wrong-owner responses cannot advance sync', async () => {
  const item_key = 'record:1';
  const base = { [item_key]: { revision: 1 } };
  for (const invalid of [[], [{item_key, revision: 1, user_id: 'u'}], [{item_key, revision: 2, user_id: 'other'}]]) {
    const pages = [[{ item_key, revision: 2 }], invalid];
    await assert.rejects(cloud.listChanges(async () => pages.shift(), 'u', base,
      (row, user) => assert.equal(row.user_id, user)));
  }
});

test('a pull saves one batch before acknowledging revisions and retries failed storage', async () => {
  const server = backend();
  for (let i = 0; i < 100; i++) await server.put('u', 'record:' + i, {i}, 0);
  const local = {}, events = [];
  let fail = true;
  const engine = new sync.Engine({
    project: 'test', transport: server, read: () => local,
    applyBatch(rows) {
      assert.equal(rows.length, 100);
      if (fail) throw Error('full');
      events.push('apply');
      for (const row of rows) local[row.item_key] = row.payload;
    },
    saveMeta() { events.push('meta'); },
  });
  engine.bind('u');
  events.length = 0;
  await engine.sync();
  assert.deepEqual(engine.meta.base, {});
  fail = false;
  await engine.sync();
  await engine.sync();
  assert.deepEqual(events, ['apply', 'meta']);
  assert.equal(Object.keys(engine.meta.base).length, 100);
});
