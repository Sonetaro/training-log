'use strict';

const TrainingSync = (() => {
  const clone = value => JSON.parse(JSON.stringify(value));
  // Payloads are JSON values. Compare directly without serializing or sorting keys.
  function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!equal(a[i], b[i])) return false;
      return true;
    }
    if (Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) if (!Object.hasOwn(b, key) || !equal(a[key], b[key])) return false;
    return true;
  }
  const same = (left, right) => equal(left ?? null, right ?? null);
  const valueOf = row => row && !row.deleted ? row.payload : null;
  const blankMeta = () => ({ version: 1, project: '', ownerId: null, base: {} });
  const validMeta = meta => meta && meta.version === 1 && typeof meta.project === 'string' && (meta.ownerId === null || typeof meta.ownerId === 'string') && meta.base && typeof meta.base === 'object' && !Array.isArray(meta.base) && Object.entries(meta.base).every(([key, row]) => row && row.item_key === key && Number.isSafeInteger(row.revision) && row.revision > 0 && typeof row.deleted === 'boolean');
  const recordPayload = (record, model) => ({
    id: record.id,
    date: record.date,
    mode: record.mode,
    ...(record.menuLabel ? { menuLabel: record.menuLabel } : {}),
    ...(record.rotation ? { rotation: [...record.rotation] } : {}),
    ...(record.cycleStep === undefined ? {} : { cycleStep: record.cycleStep }),
    exercises: record.exercises.map(exercise => ({
      name: exercise.name,
      bodyweight: model.isBodyweight(exercise),
      ...(exercise.assistKg === undefined ? {} : { assistKg: exercise.assistKg }),
      sets: exercise.sets.map(set => ({ w: set.w, r: set.r, ...(set.recordedAt ? { recordedAt: set.recordedAt } : {}) })),
    })),
  });
  const itemsFromData = (data, base, model, defaults) => {
    const records = new Map(data.history.map(record => [record.id, record]));
    Object.values(data.drafts).forEach(record => {
      if (records.has(record.id) || base['record:' + record.id] || record.exercises.some(exercise => exercise.sets.some(model.entered))) records.set(record.id, record);
    });
    const items = Object.fromEntries([...records].map(([id, record]) => ['record:' + id, recordPayload(record, model)]));
    if (data.menusEdited || base.menus || !same(data.menus, defaults)) items.menus = clone(data.menus);
    return items;
  };
  const validPayload = (key, payload, model) => key === 'menus' ? model.validMenus(payload) : key.startsWith('record:') && payload?.id === key.slice(7) && model.isRecord(payload);

  class Engine {
    constructor({ project, meta = blankMeta(), read, apply, applyBatch, canApply = () => true, saveMeta, transport, onStatus = () => {} }) {
      if (!validMeta(meta)) throw Error('同期情報を読み込めません');
      this.project = project;
      this.meta = { ...meta, base: { ...meta.base } };
      this.read = read;
      this.applyBatch = applyBatch || (rows => rows.forEach(apply));
      this.canApply = canApply;
      this.deferred = false;
      this.saveMeta = saveMeta;
      this.transport = transport;
      this.onStatus = onStatus;
      this.userId = null;
      this.epoch = 0;
      this.conflicts = {};
      this.running = null;
    }
    bind(userId) {
      if (userId && ((this.meta.ownerId && this.meta.ownerId !== userId) || (this.meta.project && this.meta.project !== this.project))) throw Error('この端末の記録は別のアカウントまたは保存先と接続されています。元のアカウントでログインしてください。');
      if (userId !== this.userId) this.epoch++;
      if (userId && (!this.meta.ownerId || !this.meta.project)) {
        const next = { ...this.meta, project: this.project, ownerId: userId };
        this.saveMeta(next);
        this.meta = next;
      }
      this.userId = userId;
    }
    pending() {
      const local = this.read(this.meta.base);
      return [...new Set([...Object.keys(local), ...Object.keys(this.meta.base)])].filter(key => !same(local[key], valueOf(this.meta.base[key])));
    }
    acknowledge(rows) {
      if (!rows.length) return;
      const next = { ...this.meta, base: { ...this.meta.base } };
      for (const row of rows) next.base[row.item_key] = clone(row);
      this.saveMeta(next);
      this.meta = next;
      for (const row of rows) delete this.conflicts[row.item_key];
    }
    reconcile(rows) {
      // Compare a single local snapshot, then persist once before advancing revisions.
      let local;
      const accepted = [], changes = [];
      for (const row of rows) {
        const key = row.item_key, base = this.meta.base[key];
        if (base && row.revision === base.revision) continue;
        if (base && row.revision < base.revision) throw Error('同期先の更新番号が古いため停止しました。');
        local ??= this.read(this.meta.base);
        const value = local[key] ?? null;
        if (!same(value, valueOf(row))) {
          if (!same(value, valueOf(base))) { this.conflicts[key] = clone(row); continue; }
          if (!this.canApply(row)) { this.deferred = true; continue; }
          changes.push(row);
        }
        accepted.push(row);
      }
      if (changes.length) this.applyBatch(changes);
      this.acknowledge(accepted);
    }
    async resolve(key, choice, recover) {
      const row = this.conflicts[key];
      if (!row || !['local', 'remote'].includes(choice)) return;
      recover({ key, local: this.read(this.meta.base)[key] ?? null, remote: clone(row), resolvedAt: new Date().toISOString() });
      if (choice === 'remote') this.applyBatch([row]);
      this.acknowledge([row]);
    }
    sync() {
      if (this.running) return this.running;
      if (!this.userId) return Promise.resolve();
      const epoch = this.epoch;
      const active = () => this.userId && this.epoch === epoch;
      this.running = (async () => {
        this.onStatus('syncing');
        this.deferred = false;
        const rows = await this.transport.list(this.userId, this.meta.base);
        if (!active()) return;
        this.reconcile(rows);
        const pending = this.pending();
        for (const key of pending) {
          if (!active()) return;
          if (this.conflicts[key]) continue;
          const payload = this.read(this.meta.base)[key] ?? null;
          const result = await this.transport.put(this.userId, key, payload, this.meta.base[key]?.revision || 0);
          if (!active()) return;
          if (result.ok) this.acknowledge([result.item]);
          else this.reconcile([result.item]);
        }
        if (active()) this.onStatus(Object.keys(this.conflicts).length ? 'conflict' : pending.length && this.pending().length ? 'pending' : this.deferred ? 'editing' : 'synced');
      })().catch(error => {
        if (active()) this.onStatus('error', error);
      }).finally(() => { this.running = null; });
      return this.running;
    }
  }
  return { Engine, clone, same, valueOf, blankMeta, validMeta, recordPayload, itemsFromData, validPayload };
})();

if (typeof module !== 'undefined') module.exports = TrainingSync;
