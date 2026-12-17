'use strict';

const TrainingSync = (() => {
  const clone = value => JSON.parse(JSON.stringify(value));
  const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  const same = (left, right) => canonical(left ?? null) === canonical(right ?? null);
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
    constructor({ project, meta = blankMeta(), read, apply, canApply = () => true, saveMeta, transport, onStatus = () => {} }) {
      if (!validMeta(meta)) throw Error('同期情報を読み込めません');
      this.project = project;
      this.meta = clone(meta);
      this.read = read;
      this.apply = apply;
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
      if (userId) {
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
    acknowledge(row) {
      const next = { ...this.meta, base: { ...this.meta.base, [row.item_key]: clone(row) } };
      this.saveMeta(next);
      this.meta = next;
      delete this.conflicts[row.item_key];
    }
    reconcile(row) {
      const key = row.item_key;
      const base = this.meta.base[key];
      // Unchanged revisions are common when polling large imported histories.
      if (base && base.revision === row.revision && same(base, row)) return;
      const local = this.read(this.meta.base)[key] ?? null;
      const remote = valueOf(row);
      if (same(local, remote)) { this.acknowledge(row); return; }
      if (base && row.revision < base.revision) throw Error('同期先の更新番号が古いため停止しました。');
      if (base && row.revision === base.revision) return;
      if (same(local, valueOf(base))) {
        if (!this.canApply(row)) { this.deferred = true; return; }
        this.apply(row);
        this.acknowledge(row);
      } else {
        this.conflicts[key] = clone(row);
      }
    }
    async resolve(key, choice, recover) {
      const row = this.conflicts[key];
      if (!row || !['local', 'remote'].includes(choice)) return;
      recover({ key, local: this.read(this.meta.base)[key] ?? null, remote: clone(row), resolvedAt: new Date().toISOString() });
      if (choice === 'remote') this.apply(row);
      this.acknowledge(row);
    }
    sync() {
      if (this.running) return this.running;
      if (!this.userId) return Promise.resolve();
      const epoch = this.epoch;
      const active = () => this.userId && this.epoch === epoch;
      this.running = (async () => {
        this.onStatus('syncing');
        this.deferred = false;
        const rows = await this.transport.list(this.userId);
        if (!active()) return;
        for (const row of rows) this.reconcile(row);
        for (const key of this.pending()) {
          if (!active()) return;
          if (this.conflicts[key]) continue;
          const payload = this.read(this.meta.base)[key] ?? null;
          const result = await this.transport.put(this.userId, key, payload, this.meta.base[key]?.revision || 0);
          if (!active()) return;
          if (result.ok) this.acknowledge(result.item);
          else this.reconcile(result.item);
        }
        if (active()) this.onStatus(Object.keys(this.conflicts).length ? 'conflict' : this.pending().length ? 'pending' : this.deferred ? 'editing' : 'synced');
      })().catch(error => {
        if (active()) this.onStatus('error', error);
      }).finally(() => { this.running = null; });
      return this.running;
    }
  }
  return { Engine, clone, same, valueOf, blankMeta, validMeta, recordPayload, itemsFromData, validPayload };
})();

if (typeof module !== 'undefined') module.exports = TrainingSync;
