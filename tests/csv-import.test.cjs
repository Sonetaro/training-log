const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const csv = require('../csv-import.js');
const model = require('../model.js');
const sync = require('../sync.js');
const header = csv.columns.join(',') + '\n';
const sample = csv.example + '\n2026-12-10,2,スクワット,1,weight,65,8,,\n2026-12-11,1,腕立て伏せ,1,bodyweight,,10,,';
const make = id => csv.build(csv.inspect(csv.parse(sample),[]),id);

test('CSV import preserves sessions, repeated sets, assistance and missing timestamps without advancing rotation',()=>{
  const batch = model.uid();
  const records = make(batch);
  assert.equal(records.length,3);
  const [first,second] = records;
  assert.notEqual(first.mode,second.mode);
  assert.equal(first.menuLabel,'移行記録 1');
  assert.equal(second.menuLabel,'移行記録 2');
  for(const r of records) {
    assert.ok(model.isRecord(r));
    assert.deepEqual(sync.recordPayload(r,model),r);
    assert.equal(r.cycleStep,undefined);
  }
  assert.equal(model.countSets(first),5);
  assert.equal(first.exercises[0].sets[0].recordedAt,'2026-12-10T09:30:00.000Z');
  assert.equal(first.exercises[0].sets[1].recordedAt,undefined);
  assert.equal(first.exercises[1].sets[0].w,'-20');
  assert.equal(first.exercises[1].sets[1].w,'');
  assert.equal(first.exercises[2].sets[0].w,'5');
  const day = model.fresh([],'2026-12-01');
  model.updateSet(day,0,0,'w','50'); model.updateSet(day,0,0,'r','5');
  const original = model.syncRecord([],day);
  assert.equal(model.nextCycleStep([...records,...original],'2026-12-17'),model.nextCycleStep(original,'2026-12-17'));
  assert.ok(csv.inspect(csv.parse(sample),records).every(e=>e.warning && !e.include));
});

test('CSV handles BOM, quoted commas and line breaks, and blocks invalid rows',()=>{
  const rows = csv.parse('\uFEFF'+header+'2026-12-10,1,"A, ""B""",1,weight,50,8,,"確認\n必要"\r\n');
  assert.equal(rows[0].exercise,'A, "B"');
  assert.equal(csv.issue(rows[0]),'確認\n必要');
  assert.throws(()=>csv.build(csv.inspect(rows,[]),model.uid()),/修正/);
  for(const change of [{date:'2026-02-29'},{reps:'-1'},{kg:'-20'},{kg:'1e2'},{time:'25:01'},{exercise:''},{set:'0'},{session:'0'},{load_type:'toString'}]){
    assert.ok(csv.issue({...rows[0],review:'',...change}));
  }
  for (const bad of ['','wrong,fields\n1,2',header+'x,y',header+'"oops',header]) assert.throws(()=>csv.parse(bad));
  const legacy = csv.parse('type,date,exercise,weight,reps,bodyWeight,bodyFat,muscleMass\nworkout,2026-12-01,ディップ,,5,,,\nworkout,2026-12-01,ディップ,,5,,,');
  assert.equal(legacy[0].load_type,'bodyweight');
  assert.equal(legacy[1].set,'2');
  const [chin] = csv.parse('type,date,exercise,weight,reps,include\nworkout,2026-12-01,懸垂,20,6,true');
  assert.equal(chin.load_type,'added');
  assert.match(csv.issue(chin),/補助/);
  assert.equal(chin.include,undefined);
});

test('conflicting set numbers must be resolved while same weight with distinct numbers is valid',()=>{
  const rows = csv.parse(csv.example);
  rows.push({...rows[0],line:7});
  const entries=csv.inspect(rows,[]);
  assert.equal(entries[1].include,true);
  assert.equal(entries.at(-1).include,false);
  rows.at(-1).include=true;
  assert.throws(()=>csv.build(csv.inspect(rows,[]),model.uid()));
  rows[0].include=false;
  assert.equal(model.countSets(csv.build(csv.inspect(rows,[]),model.uid())[0]),5);
});

test('file preview, login, confirmation, undo and stale preview protection',async()=>{
  const nodes = new Map(), calls = [];
  const element = id => {
    if (!nodes.has(id)) nodes.set(id,{querySelectorAll:()=>[],replaceChildren(){this.innerHTML='';},reset(){}});
    return nodes.get(id);
  };
  global.TrainingModel = model;
  global.TrainingSync = sync;
  global.confirm = () => false;
  try {
    const controller = csv.createCSVImport({element,escapeHTML:String});
    let base = {};
    const request = async (user,path,options)=>{
      const params=JSON.parse(options.body);
      calls.push({user,path,params});
      if (params.p_action==='undo') { base={};return {removed:1,kept:0}; }
      const [payload]=params.p_records;
      const key='record:'+payload.id;
      base={[key]:{item_key:key,revision:1,updated_at:new Date().toISOString(),payload}};
      return {added:1};
    };
    controller.setUser(null);
    const file=element('csvFile'),save=element('csvSave');
    file.files=[{size:500,text:async()=>csv.example}];
    await file.onchange();
    assert.ok(save.hidden);
    assert.equal(element('csvSummary').textContent,'1日・3種目・5セット');
    controller.setUser('alice',request,async()=>base);
    controller.refresh(base);
    await save.onclick();
    assert.equal(calls.length,0);
    global.confirm=()=>true;
    await save.onclick();
    assert.equal(calls.length,1);
    assert.equal(calls[0].user,'alice');
    assert.equal(calls[0].path,'rpc/import_workouts');
    assert.equal(calls[0].params.p_action,'add');
    assert.equal(element('csvBatches').hidden,false);
    assert.ok(element('csvPreview').hidden);
    await file.onchange();
    assert.ok(save.disabled);
    const undo=calls[0].params.p_batch;
    await element('csvUndoList').onclick({target:{dataset:{undo}}});
    assert.equal(calls[1].params.p_batch,undo);
    assert.equal(calls[1].params.p_action,'undo');
    assert.equal(save.disabled,false);
    element('csvText').oninput();
    await save.onclick();
    assert.equal(calls.length,2);
    assert.ok(element('csvPreview').hidden);
    await file.onchange();
    const [record] = make(model.uid());
    base={x:{item_key:'record:'+record.id,revision:1,payload:record,updated_at:new Date().toISOString()}};
    await save.onclick();
    assert.match(element('csvStatus').textContent,/履歴が変わり/);
    assert.equal(calls.length,2);
    controller.setUser(null);
    assert.ok(element('csvPreview').hidden && element('csvBatches').hidden);
  } finally { delete global.TrainingModel; delete global.TrainingSync; delete global.confirm; }
});

test('batch write is owner-only, atomic, idempotent and undo preserves edited records',async()=>{
  const db = new PGlite();
  const alice = '11111111-1111-4111-8111-111111111111';
  const bob = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$; grant usage on schema public, auth to authenticated, anon, service_role;");
    await db.query('insert into auth.users(id) values ($1), ($2)', [alice, bob]);
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261208092114_training_sync.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210070717_training_program_cycle.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211082649_personal_rotations.sql'), 'utf8'));
    await db.exec(`create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims', true), ''),'{}')::jsonb$$;
      create table auth.oauth_consents(user_id uuid,client_id uuid,revoked_at timestamptz);
      create table auth.sessions(id uuid,user_id uuid,oauth_client_id uuid,not_after timestamptz);
      insert into auth.oauth_consents values ('${alice}','${bob}',null);
      insert into auth.sessions values ('${alice}','${alice}','${bob}',null);`);
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211132907_restrict_oauth_to_workout_reads.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../supabase/migrations/20261217054926_csv_workout_import.sql'),'utf8'));
    const id = model.uid(), records=make(id);
    const apply = async (action='add',batch=id,items=records,seen={})=>
      (await db.query('select public.import_workouts($1,$2,$3::jsonb,$4::jsonb) as result',
        [action,batch,JSON.stringify(items),JSON.stringify(seen)])).rows[0].result;
    const asUser=async(uid,claims={})=>{
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[uid,JSON.stringify(claims)]);
      await db.exec('set role authenticated');
    };
    const live=async()=> (await db.query('select payload from public.training_items where not deleted')).rows;
    await db.exec('set role anon');
    await assert.rejects(apply(),/permission denied/);
    await asUser(alice,{client_id:bob});
    await assert.rejects(apply(),/Interactive/);
    await asUser(alice);
    const broken=structuredClone(records);
    broken[1].exercises[0].sets[0].w='bad';
    await assert.rejects(apply('add',id,broken),/Invalid training/);
    assert.equal((await live()).length,0);
    assert.deepEqual(await apply(),{added:3});
    assert.deepEqual(await apply(),{alreadyProcessed:true});
    assert.equal((await live()).length,3);
    const next=model.uid();
    assert.deepEqual(await apply('add',next,make(next)),{changed:true});
    await asUser(bob);
    assert.equal((await live()).length,0);
    assert.deepEqual(await apply('undo'),{removed:0,kept:0});
    await asUser(alice);
    const edited=structuredClone(records[0]);
    edited.exercises[0].sets[0].r='12';
    await db.query('select public.save_training_item($1,$2::jsonb,1)', ['record:'+edited.id,JSON.stringify(edited)]);
    assert.deepEqual(await apply('undo'),{removed:2,kept:1});
    assert.deepEqual(await live(),[{payload:edited}]);
    assert.deepEqual(await apply('undo'),{removed:0,kept:1});
    assert.deepEqual(await apply(),{alreadyProcessed:true});
  } finally { await db.close(); }
});
