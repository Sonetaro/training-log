'use strict';

const WorkoutCSV = (() => {
  const model = typeof TrainingModel === 'undefined' ? require('./model.js') : TrainingModel;
  const columns = 'date,session,exercise,set,load_type,kg,reps,time,review'.split(',');
  const types = { weight: '重量', bodyweight: '自重', added: '加重', assisted: '補助' };
  const example = [columns.join(','),
    '2026-12-10,1,ベンチプレス,1,weight,60,8,18:30,',
    '2026-12-10,1,ベンチプレス,2,weight,60,8,,',
    '2026-12-10,1,懸垂,1,assisted,20,6,,',
    '2026-12-10,1,懸垂,2,bodyweight,,5,,',
    '2026-12-10,1,ディップス,1,added,5,8,,'].join('\r\n');
  const prompt = '添付の筋トレ記録を、下の見本と同じ9列のUTF-8 CSVファイルに変換してください。見本のデータは含めないでください。1セット1行、日付はYYYY-MM-DD、sessionは同じ日のトレーニングごとに1から、setは同じ日・session・種目ごとに1から付けてください。重量種目はweight、自重はbodyweight（kgは空欄）、加重はadded、補助はassisted（補助量を正のkgで記入）。時刻は日本時間HH:MM、不明なら空欄。同一重量・回数の連続セットも残してください。画像の重なり、単位、片手と両手、読み取りが不確かな値は推測せずreview列に理由を書き、問題なければ空欄にしてください。カンマや改行を含む欄はダブルクォートで囲んでください。日付別のセット数と要確認の行をCSVの外で教えてください。\n\n' + example;

  function parse(text) {
    if (text.length > 2000000) throw Error('ファイルを分けてください（2 MBまで）。');
    const table = [];
    let fields = [], value = '', quoted = false, closed = false, line = 1, start = 1;
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (/[\0\uFFFD]/.test(text)) throw Error('UTF-8形式で保存したCSVを選んでください。');
    for (let i = 0; i <= text.length; i++) {
      const c = text[i] ?? '\n';
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { value += '"'; i++; }
          else { quoted = false; closed = true; }
        } else { value += c; if (c === '\n') line++; }
      } else if (c === ',' || c === '\n') {
        fields.push(value.trim());
        if (fields.length > 32) throw Error('列数が多すぎます。CSV見本を確認してください。');
        value = ''; closed = false;
        if (c === '\n') {
          if (fields.some(Boolean)) table.push({ fields, line: start });
          if (table.length > 5001) throw Error('5,000セット以内に分けてください。');
          fields = []; start = ++line;
        }
      } else if (c === '"' && !value && !closed) quoted = true;
      else if (c === '"' || (closed && !/\s/.test(c))) throw Error(start + '行目の引用符を確認してください。');
      else value += c;
    }
    if (quoted) throw Error(start + '行目の引用符が閉じていません。');
    const header = table.shift()?.fields || [];
    const has = keys => keys.every(key => header.includes(key));
    const standard = has(columns.slice(0,7)) && header.every(key => columns.includes(key));
    const legacy = !standard && has(['type','date','exercise','weight','reps']);
    if ((!standard && !legacy) || new Set(header).size !== header.length)
      throw Error('見出しを確認してください。CSV見本と同じ列名が必要です。');
    if (!table.length) throw Error('セットの行がありません。');
    const counts = new Map();
    return table.map(({fields,line}) => {
      if (fields.length !== header.length) throw Error(line + '行目の列数が見出しと違います。');
      const row = {time:'',review:'', ...Object.fromEntries(header.map((key,i)=>[key,fields[i]])),line};
      if (legacy) {
        if (row.type !== 'workout' || row.bodyWeight || row.bodyFat || row.muscleMass)
          throw Error(line + '行目に筋トレ以外のデータがあります。筋トレだけのCSVを選んでください。');
        const key = JSON.stringify([row.date,row.exercise]);
        counts.set(key,(counts.get(key) || 0) + 1);
        const bw = model.isBodyweight({name:row.exercise});
        row.session = '1'; row.set = String(counts.get(key));
        row.load_type = bw ? (Number(row.weight) > 0 ? 'added' : 'bodyweight') : 'weight';
        row.kg = bw && Number(row.weight) === 0 ? '' : row.weight;
        if (bw && row.weight && Number(row.weight) !== 0) row.review = '加重か補助かを確認';
      }
      return Object.fromEntries([...columns, 'line'].map(key => [key,row[key]]));
    });
  }

  function draftRows(sets) {
    if (!Array.isArray(sets) || !sets.length || sets.length > 100) throw Error('下書きの形式を確認してください。');
    return sets.map((set,i) => {
      const row = {line:i+1};
      for (const key of columns) {
        if (typeof set?.[key] !== 'string') throw Error('下書きの項目を確認してください。');
        row[key] = set[key].trim();
      }
      return row;
    });
  }

  function issue(row) {
    if (!model.validDate(row.date)) return '日付を確認';
    if (!/^[1-9]\d{0,2}$/.test(row.session)) return 'セッション番号は1〜999';
    if (!row.exercise || row.exercise.length > 80 || /[\u0000-\u001f]/.test(row.exercise)) return '種目名は1〜80文字';
    if (!/^[1-9]\d{0,2}$/.test(row.set) || +row.set > 200) return 'セット番号は1〜200';
    if (!Object.hasOwn(types,row.load_type)) return '重量の種類を確認';
    if (row.load_type === 'bodyweight') {
      if (row.kg !== '' && !/^0(?:\.0+)?$/.test(row.kg)) return '自重のkgは空欄か0';
    } else if (!/^\d{1,5}(?:\.\d{1,5})?$/.test(row.kg) || (+row.kg === 0 && row.load_type !== 'weight'))
      return '重量を正のkgで入力';
    if (!/^\d{1,5}(?:\.0+)?$/.test(row.reps) || Number(row.reps) < 1) return '回数は1以上の整数';
    if (row.time && !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(row.time)) return '時刻はHH:MM';
    return row.review;
  }

  function asSet(row) {
    const w = row.load_type === 'bodyweight' ? '' : String((row.load_type === 'assisted' ? -1 : 1) * Number(row.kg));
    const time = row.time && row.date + 'T' + row.time + (row.time.length === 5 ? ':00' : '') + '+09:00';
    return {w, r:String(Number(row.reps)), ...(time ? {recordedAt:new Date(time).toISOString()} : {})};
  }

  // Match by occurrence as well as position so repeated equal sets remain distinct.
  function inspect(rows, records) {
    const known = new Map(), positions = new Set(), seen = new Map(), selected = new Set(), used = new Map();
    const signature = (day,name,bw,set) => JSON.stringify([day,name,bw,Number(set.w),Number(set.r)]);
    for (const record of records) for (const exercise of record.exercises) {
      exercise.sets.forEach((set,i) => {
        if (!model.entered(set)) return;
        const key = signature(record.date,exercise.name,model.isBodyweight(exercise),set);
        known.set(key,(known.get(key)||0)+1);
        positions.add(JSON.stringify([record.date,exercise.name,i+1]));
      });
    }
    return rows.map(row => {
      const problem = issue(row);
      const unique = JSON.stringify([row.date,row.session,row.exercise,row.set]);
      const prior = seen.get(unique);
      if (!prior) seen.set(unique,row);
      let warning = '', conflict = '';
      if (prior) {
        warning = '取り込み内で番号が重複（' + prior.line + '行目）';
        if (row.include === true && selected.has(unique)) conflict = 'セット番号を修正するか片方を除外';
      }
      if (!problem && !warning) {
        const key = signature(row.date,row.exercise,row.load_type !== 'weight',asSet(row));
        const count = (used.get(key)||0)+1;
        used.set(key,count);
        if (count <= (known.get(key)||0)) warning = '履歴に同じセットあり';
        else if (positions.has(JSON.stringify([row.date,row.exercise,+row.set]))) warning = '同日の同じ種目に記録あり';
      }
      const include = row.include ?? !warning;
      if (include) selected.add(unique);
      return {row,include,warning,problem:problem || conflict};
    });
  }

  function build(entries, batch) {
    const groups = new Map();
    for (const {row,include,problem} of entries) {
      if (!include) continue;
      if (problem || issue(row)) throw Error(row.line + '行目を修正または除外してください。');
      const key = row.date + '/' + row.session;
      if (!groups.has(key)) groups.set(key,{date:row.date,session:row.session,exercises:new Map()});
      const group = groups.get(key);
      const bw = row.load_type !== 'weight';
      const kind = JSON.stringify([row.exercise,bw]);
      if (!group.exercises.has(kind)) group.exercises.set(kind,{name:row.exercise,bodyweight:bw,sets:new Map()});
      const exercise = group.exercises.get(kind);
      if (exercise.sets.has(row.set)) throw Error(row.line + '行目のセット番号が重複しています。');
      exercise.sets.set(row.set,asSet(row));
    }
    if (!groups.size || groups.size > 300) throw Error('1回に取り込めるのは1〜300セッションです。');
    return [...groups.values()].map(({date,session,exercises},i) => {
      if (exercises.size > 100) throw Error(date + 'の種目数が100を超えています。');
      const mode = 'M' + model.uid().replaceAll('-','');
      return {id:'csv:' + batch + ':' + (i+1),date,mode,rotation:[mode],menuLabel:'移行記録 ' + session,
        exercises:[...exercises.values()].map(({name,bodyweight,sets})=>({
          name,bodyweight,sets:[...sets].sort(([a],[b])=>a-b).map(([,set])=>set),
        }))};
    });
  }

  return {columns,types,example,prompt,parse,draftRows,inspect,build,asSet,issue};
})();
if (typeof module !== 'undefined') module.exports = {...WorkoutCSV,createCSVImport};

function createCSVImport({ element: el, escapeHTML: esc }) {
  const csv = WorkoutCSV, file = el('csvFile'), status = el('csvStatus');
  const panel = el('csvImport'), preview = el('csvPreview'), list = el('csvRows');
  const form = el('csvEditForm'), dialog = el('csvEdit'), save = el('csvSave');
  const inbox = el('draftList'), inboxStatus = el('draftStatus');
  let fromChat = false, listId = 0;
  const pageSize = 30;
  let user, request, sync, generation = 0, loading = 0, locked = false;
  let base = {}, rows = [], entries = [], page = 0, editing, batch, snapshot;
  const message = text => { status.textContent = text; };
  const visibleRecords = source => Object.values(source).filter(item => !item.deleted && item.item_key.startsWith('record:'));
  function currentRevisions(source) {
    const days = new Set(rows.map(row => row.date));
    return Object.fromEntries(visibleRecords(source).filter(item => days.has(item.payload.date)).map(item => [item.item_key,item.revision]));
  }

  function clear() {
    loading++;
    fromChat = false;
    rows = []; entries = []; editing = batch = null; page = 0;
    list.replaceChildren();
    preview.hidden = true;
    el('csvOnlyIssues').checked = false;
    file.value = el('csvText').value = '';
    if (dialog.open) dialog.close();
    form.reset();
    el('csvReason').textContent = '';
    message('');
  }

  function lock(value) {
    locked = value;
    for (const item of panel.querySelectorAll('button, input, textarea')) item.disabled = value;
    if (!value) { render(); batches(); }
  }

  function setUser(next, send, reload) {
    if (user === next) return;
    generation++;
    loading++;
    if (user) clear();
    user = next; request = send; sync = reload; base = {};
    listId++;
    inbox.innerHTML = inboxStatus.textContent = '';
    el('draftInbox').hidden = true;
    el('csvSource').open = !user;
    el('csvLogin').hidden = !!user;
    save.hidden = !user;
    lock(false);
    if (panel.open) void loadInbox();
  }

  function draftRequest(action,id) {
    return request(user,'rpc/workout_draft',{
      method:'POST', cache:'no-store', body:JSON.stringify({p_action:action,p_id:id}),
    });
  }

  async function loadInbox() {
    if (!user || locked) return;
    const id = ++listId;
    inboxStatus.textContent = '下書きを確認中…';
    try {
      const drafts = await draftRequest('list');
      if (id !== listId) return;
      el('draftInbox').hidden = !drafts.length;
      inbox.innerHTML = drafts.map(d => {
        const period = d.first_day ? d.first_day + (d.last_day !== d.first_day ? ' 〜 '+d.last_day : '') : '日付なし';
        const expires = new Date(d.expires_at).toLocaleString('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
        return '<article><strong>'+esc(period)+' · '+esc(d.count)+'セット</strong>' +
          '<div class="row between wrap"><small>接続 …'+esc(d.client.slice(-6))+' · '+esc(expires)+'まで</small>' +
          '<div><button data-open="'+esc(d.id)+'">確認</button> <button class="text-button danger" data-discard="'+esc(d.id)+'">破棄</button></div></div></article>';
      }).join('');
      inboxStatus.textContent = drafts.length ? '未登録の下書き '+drafts.length+'件' : '未処理の下書きはありません。';
      if (fromChat && !drafts.some(d=>d.id===batch)) {
        clear(); message('この下書きは処理済み、または期限切れです。履歴をご確認ください。');
      }
    } catch {
      if (id === listId && user) el('draftInbox').hidden = false;
      if (id === listId) inboxStatus.textContent = '下書きを取得できません。通信状態を確認して更新してください。';
    }
  }

  panel.ontoggle = () => { if (panel.open) return loadInbox(); };
  el('draftRefresh').onclick = loadInbox;
  inbox.onclick = async event => {
    const {open,discard} = event.target.dataset;
    const id = open || discard;
    if (!id || !user || locked) return;
    if (discard && !confirm('この下書きを破棄しますか？ 登録済みの記録は変わりません。')) return;
    if (open && rows.length && !confirm('確認中の編集を閉じて、この下書きを開きますか？')) return;
    const token = generation;
    listId++; loading++;
    lock(true);
    try {
      const result = await draftRequest(discard ? 'discard' : 'open',id);
      if (generation !== token) return;
      if (result.unavailable || result.discarded) {
        if (fromChat && batch === id) clear();
        message(result.discarded ? '下書きを破棄しました。' : 'この下書きは処理済み、または期限切れです。');
        return;
      }
      const parsed = csv.draftRows(result.sets);
      const latest = await sync();
      if (generation !== token) return;
      if (!latest) { message('同期が完了してから下書きを開いてください。'); return; }
      clear();
      base = latest; rows = parsed; batch = id; fromChat = true;
      el('csvSource').open = false;
      message('ChatGPTの下書きです。内容を確認してください。編集は取り込むまで保存されません。');
      render();
      status.scrollIntoView?.({block:'nearest'});
    } catch {
      if (generation === token) message('下書きを処理できませんでした。更新してもう一度確認してください。');
    } finally {
      if (generation === token) { lock(false); await loadInbox(); }
    }
  };

  function render() {
    preview.hidden = !rows.length;
    if (!rows.length) return;
    entries = csv.inspect(rows,visibleRecords(base).map(item => item.payload));
    snapshot = currentRevisions(base);
    const selected = entries.filter(e => e.include);
    const valid = selected.filter(e => !e.problem);
    const days = [...new Set(valid.map(e=>e.row.date))].sort();
    const exercises = new Set(valid.map(({row:r})=>r.exercise));
    const blocked = selected.length - valid.length;
    const warnings = entries.filter(e=>e.warning).length;
    const period = days.length ? days[0] + (days.length > 1 ? ' 〜 ' + days.at(-1) : '') + ' · ' : '';
    el('csvSummary').textContent = days.length + '日・' + exercises.size + '種目・' + valid.length + 'セット';
    el('csvInfo').textContent = period + '要確認 ' + blocked + '件 / 重複候補 ' + warnings + '件 / 除外 ' + (entries.length-selected.length) + '件' +
      (warnings ? '。重複候補は初期状態で除外します。' : '') + (blocked ? ' 要確認の行を修正するかチェックを外してください。' : '');
    save.disabled = locked || !!blocked || !valid.length;
    save.textContent = valid.length + 'セットを取り込む';
    const filtered = entries.map((e,i)=>({...e,i})).filter(e=>!el('csvOnlyIssues').checked || e.problem || e.warning)
      .sort((a,b)=>a.row.date.localeCompare(b.row.date) || +a.row.session - +b.row.session || a.i-b.i);
    const pages = Math.max(1,Math.ceil(filtered.length/pageSize));
    page = Math.min(page,pages-1);
    el('csvPager').hidden = pages===1;
    el('csvBack').disabled = page===0;
    el('csvNext').disabled = page===pages-1;
    el('csvPage').textContent = (page+1)+' / '+pages;
    const counts = new Map();
    for (const {row:r} of valid) {
      const key = r.date+'/'+r.session;
      counts.set(key,(counts.get(key)||0)+1);
    }
    let previous;
    list.innerHTML = filtered.slice(page*pageSize,(page+1)*pageSize).map(({row:r,i,include,problem,warning})=>{
      const key = r.date+'/'+r.session;
      const heading = previous === key ? '' : '<h4>'+esc(r.date || '日付なし')+'　'+esc(r.session)+'回目 · '+(counts.get(key)||0)+'セット</h4>';
      previous = key;
      const type = Object.hasOwn(csv.types,r.load_type) ? csv.types[r.load_type] : '種類不明';
      const label = r.exercise+' '+r.set+'組目 · '+type+(r.kg ? ' '+r.kg+' kg' : '')+' × '+r.reps+'回 '+r.time;
      const reason = [...new Set([problem,r.review,warning])].filter(Boolean).join(' / ');
      return heading+'<article><div class="row between"><label class="checkbox"><input data-check="'+i+'" type="checkbox" '+(include?'checked':'')+'><span>'+esc(label)+'</span></label>' +
        '<button data-fix="'+i+'" aria-label="'+r.line+'行目を編集">編集</button></div>' +
        (reason ? '<small class="csv-issue">'+r.line+'行目 · '+esc(reason)+'</small>' : '')+'</article>';
    }).join('') || '<p class="muted">該当する行はありません。</p>';
  }

  function batches() {
    const groups = new Map();
    for (const item of visibleRecords(base)) {
      const match = /^record:csv:([a-f0-9-]{36}):\d+$/.exec(item.item_key);
      if (!match || item.revision !== 1) continue;
      const id = match[1];
      if (!groups.has(id)) groups.set(id,{id,at:item.updated_at,n:0,sets:0});
      const group = groups.get(id);
      group.source = item.payload.menuLabel?.startsWith('ChatGPT ') ? 'ChatGPT · ' : '';
      group.n++;
      group.sets += TrainingModel.countSets(item.payload);
    }
    el('csvBatches').hidden = !user || !groups.size;
    el('csvUndoList').innerHTML = [...groups.values()].sort((a,b)=>b.at.localeCompare(a.at)).map(g=>
      '<article class="row between"><small>'+g.source+esc(new Date(g.at).toLocaleString('ja-JP'))+'<br>'+g.n+'セッション · '+g.sets+'セット</small>' +
      '<button class="text-button danger" data-undo="'+g.id+'">取り消す</button></article>').join('');
  }

  function refresh(latest) {
    if (!user || locked || !latest) return;
    const changed = rows.length && !TrainingSync.same(snapshot,currentRevisions(latest));
    base = latest;
    if (changed) {
      for (const row of rows) if (row.include) delete row.include;
      render(); message('履歴を同期しました。取り込む行を確認してください。');
    }
    batches();
  }

  function previewText(text) {
    try {
      const parsed = csv.parse(text);
      rows = parsed;
      fromChat = false; batch = TrainingModel.uid(); page = 0;
      el('csvOnlyIssues').checked = false;
      render();
      el('csvPaste').open = false;
      message('読み込みました。まだ保存されていません。');
    } catch (error) {
      rows = []; render(); message(error.message);
    }
  }

  save.hidden = true;
  el('csvSample').href = 'data:text/csv;charset=utf-8,'+encodeURIComponent('\uFEFF'+csv.example);
  el('csvCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(csv.prompt); message('変換用の依頼文をコピーしました。'); }
    catch {
      const field = el('csvPrompt');
      field.hidden = false; field.value = csv.prompt; field.select();
      message('選択された依頼文をコピーしてください。');
    }
  };
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected || locked) return;
    const id = ++loading;
    fromChat = false; rows = []; render(); el('csvText').value = '';
    if (selected.size > 2000000) { message('ファイルを2 MB以内に分けてください。'); return; }
    message('読み込み中…');
    try {
      const text = await selected.text();
      if (id === loading) previewText(text);
    } catch { if (id === loading) message('ファイルを開けませんでした。'); }
    finally { if (id === loading) file.value = ''; }
  };
  el('csvText').oninput = () => {
    loading++;
    if (rows.length) {
      fromChat = false; rows = []; entries = []; batch = null;
      list.replaceChildren(); render();
    }
    message('「内容を確認」で取り込むセットを確認してください。');
  };
  el('csvParse').onclick = () => { loading++; previewText(el('csvText').value); };
  el('csvClear').onclick = clear;
  el('csvLogin').onclick = () => el('cloudAction').click();
  el('csvOnlyIssues').onchange = () => { page=0; render(); };
  for (const [id,step] of [['csvBack',-1],['csvNext',1]]) el(id).onclick = () => {
    page += step; render(); el('csvSummary').scrollIntoView();
  };
  list.onchange = event => {
    const i = event.target.dataset.check;
    if (i === undefined || locked) return;
    rows[i].include = event.target.checked;
    render();
  };
  list.onclick = event => {
    const i = event.target.dataset.fix;
    if (i === undefined || locked) return;
    editing = rows[i];
    for (const key of csv.columns.slice(0,-1)) form.elements.namedItem(key).value = editing[key];
    el('csvEditTitle').textContent = editing.line+'行目の確認';
    el('csvReason').textContent = [...new Set([entries[i].problem,editing.review,entries[i].warning])].filter(Boolean).join(' / ');
    el('csvEditError').textContent = '';
    dialog.showModal();
  };
  el('csvCancel').onclick = () => dialog.close();
  form.onsubmit = event => {
    event.preventDefault();
    if (!editing || locked) return;
    const patch = {review:''};
    for (const key of csv.columns.slice(0,-1)) patch[key] = form.elements.namedItem(key).value.trim();
    const problem = csv.issue(patch);
    if (problem) { el('csvEditError').textContent = problem; return; }
    Object.assign(editing,patch);
    delete editing.include;
    dialog.close(); render();
  };

  async function commit(undo) {
    if (!user || locked || (!undo && (!rows.length || save.disabled))) return;
    const token = generation;
    const accepting = fromChat && !undo;
    let done = false;
    listId++;
    lock(true);
    message('同期状態を確認中…');
    try {
      const latest = await sync();
      if (token !== generation) return;
      if (!latest) { message('同期が完了してから、もう一度お試しください。'); return; }
      base = latest;
      let params;
      if (undo) {
        if (!confirm('この取り込みを取り消しますか？ 編集した記録は残ります。')) { message(''); return; }
        params = {p_action:'undo',p_batch:undo};
      } else {
        if (!TrainingSync.same(snapshot,currentRevisions(latest))) {
          for (const row of rows) if (row.include) delete row.include;
          message('履歴が変わりました。重複候補をもう一度確認してください。'); return;
        }
        let records;
        try { records = csv.build(entries,batch); }
        catch (error) { message(error.message); return; }
        const days = new Set(records.map(r=>r.date));
        const seen = Object.fromEntries(visibleRecords(latest).filter(item=>days.has(item.payload.date)).map(item=>[item.item_key,item.revision]));
        const n = entries.filter(e=>e.include).length;
        const excluded = accepting && n < entries.length ? ' 除外した行を含め、この下書きは取り込み後に消えます。' : '';
        if (!confirm(days.size+'日分、'+n+'セットを自分の履歴に追加しますか？'+excluded)) { message(''); return; }
        params = {p_action:'add',p_batch:batch,p_records:records,p_seen:seen};
      }
      if (accepting) delete params.p_action;
      const route = accepting ? 'rpc/accept_workout_draft' : 'rpc/import_workouts';
      const result = await request(user,route,{method:'POST',body:JSON.stringify(params)});
      if (token !== generation) return;
      if (result.unavailable) {
        clear();
        message('この下書きは処理済み、期限切れ、または許可が停止されています。履歴を確認してください。');
        return;
      }
      done = !result.changed;
      if (done && !undo) clear();
      const updated = await sync();
      if (token !== generation) return;
      if (updated) base = updated;
      if (!done || undo) for (const row of rows) if (row.include) delete row.include;
      const notice = result.changed ? '別の端末で履歴が変わりました。重複候補を確認してください。' :
        undo ? result.removed+'セッションを取り消しました。編集済みの'+result.kept+'件は残しました。' :
        result.alreadyProcessed ? '処理済みのため再登録しませんでした。' : result.added+'セッションを取り込みました。';
      message(notice + (updated ? '' : ' 端末への反映は再同期後に確認してください。'));
    } catch {
      if (token === generation) message(done ? '処理済みです。再同期後に履歴を確認してください。' :
        '処理結果を確認できませんでした。再同期後に履歴と重複候補を確認してください。');
    } finally {
      if (token === generation) {
        lock(false);
        if (accepting) await loadInbox();
      }
    }
  }
  save.onclick = () => commit(null);
  el('csvUndoList').onclick = event => { if (event.target.dataset.undo) return commit(event.target.dataset.undo); };
  return {setUser,refresh};
}
