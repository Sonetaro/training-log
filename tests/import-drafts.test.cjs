const test = require('node:test');
const assert = require('node:assert/strict');
const {PGlite,toolsFor,setup} = require('./oauth-helper.cjs');
const csv = require('../csv-import.js');
const model = require('../model.js');
const sync = require('../sync.js');
const sample = {date:'2025-01-03',session:1,exercise:'懸垂',set:1,load_type:'assisted',kg:12.5,reps:6};

test('only approved OAuth sessions can submit, only the owner app can review and atomically accept once',async()=>{
  const db = new PGlite();
  try {
    const {alice,bob,bobApp,login,oauth,rpc,client,session,session2,other,grant,bobGrant,bobSession} = await setup(db);
    const access=(id=null,allow=null)=>rpc('import_draft_access($1,$2)',[id,allow]);
    const draft=(action,id=null,sets=null)=>rpc('workout_draft($1,$2,$3)',[action,id,sets && JSON.stringify(sets)]);
    const accept=(id,records,seen={})=>rpc('accept_workout_draft($1,$2,$3)',[id,JSON.stringify(records),JSON.stringify(seen)]);
    const {send_my_workout_draft:tool}=await toolsFor(async(name,args)=>{
      assert.equal(name,'workout_draft');
      assert.equal(args.p_action,'send');
      try { return {data:await draft('send',null,args.p_sets)}; }
      catch(error){ return {error}; }
    });
    assert.equal(tool.info.annotations.readOnlyHint,false);
    assert.equal(tool.info.annotations.destructiveHint,false);
    const sets=[sample,{...sample,set:2,time:'11:00'}, {...sample,set:3,kg:null,review:'補助量を確認'}];
    for (const invalid of [[],Array(101).fill(sample),[{...sample,user_id:bob}],[{...sample,kg:-5}],[{...sample,reps:1.5}]])
      assert.throws(()=>tool.run({sets:invalid}));
    await login();
    assert.ok((await access()).every(x=>!x.enabled));
    await assert.rejects(access(bobGrant,true),/Consent/);
    await assert.rejects(draft('send'),/Session/);
    await oauth();
    assert.match((await tool.run({sets})).content[0].text,/許可/);
    await assert.rejects(access(grant,true),/Session/);
    await login();
    await access(grant,true);
    for(const who of [[bob,bobSession,client],[alice,session2,other],[alice,session,other]]) {
      await login(...who);
      await assert.rejects(draft('send'),/consent|Session/);
    }
    await oauth();
    for(const bad of [[],[{user_id:bob}],Array(101).fill({})])
      await assert.rejects(draft('send',null,bad),/Invalid draft/);
    for(let n=0;n<2;n++) {
      const output=JSON.parse((await tool.run({sets})).content[0].text);
      assert.equal(output.status,'pending');
      assert.equal(output.sets,3);
      assert.equal(output.user_id,undefined);
    }
    await login();
    assert.equal((await db.query('select * from public.training_items')).rows.length,0);
    const list=await draft('list');
    assert.equal(list.length,1);
    const [{id,count,first_day}]=list;
    assert.equal(count,3);
    assert.equal(first_day,sample.date);
    await login(bob,bobApp);
    assert.deepEqual(await draft('list'),[]);
    for (const action of ['open','discard']) assert.ok((await draft(action,id)).unavailable);
    assert.ok((await accept(id,[])).unavailable);
    await oauth();
    for (const action of ['open','discard','list']) await assert.rejects(draft(action,id),/Session/);
    await assert.rejects(accept(id,[]),/Session/);
    await assert.rejects(rpc("import_workouts('add',$1)",[id]),/Interactive/);
    await assert.rejects(db.query('select * from training_private.workout_drafts'),/permission denied/);
    await login();
    const rows=csv.draftRows((await draft('open',id)).sets);
    assert.throws(()=>csv.build(csv.inspect(rows,[]),id),/修正/);
    rows[2].include=false;
    const records=csv.build(csv.inspect(rows,[]),id);
    assert.deepEqual(records[0].exercises[0].sets,[{w:'-12.5',r:'6'},{w:'-12.5',r:'6',recordedAt:'2025-01-03T02:00:00.000Z'}]);
    assert.deepEqual(await accept(id,records,{bad:1}),{changed:true});
    await assert.rejects(accept(id,[...records,...records]),/Invalid imported record/);
    assert.equal((await db.query('select * from public.training_items')).rows.length,0);
    assert.equal((await draft('list')).length,1);
    assert.deepEqual(await accept(id,records),{added:1});
    assert.deepEqual(await accept(id,records),{unavailable:true});
    assert.deepEqual(await draft('list'),[]);
    const saved=(await db.query('select payload from public.training_items')).rows.map(x=>x.payload);
    assert.deepEqual(saved,records);
    assert.ok(csv.inspect(rows,saved).slice(0,2).every(e=>!e.include));
    await oauth();
    for(let set=1;set<=10;set++) assert.ok(!(await tool.run({sets:[{...sample,set}]})).isError);
    assert.match((await tool.run({sets})).content[0].text,/10件/);
    await login();
    const pending=(await draft('list'))[0].id;
    await draft('discard',pending);
    assert.ok((await accept(pending,records)).unavailable);
    await db.exec("reset role; update training_private.workout_drafts set created_at=now()-interval '8 days'; set role authenticated");
    assert.deepEqual(await draft('list'),[]);
    await oauth(); await tool.run({sets});
    await login(); await access(grant,false);
    assert.deepEqual(await draft('list'),[]);
    await access(grant,true);
    await oauth(); await tool.run({sets});
    await db.exec("reset role; update auth.oauth_consents set granted_at=granted_at+interval '1 second'; set role authenticated");
    assert.match((await tool.run({sets})).content[0].text,/許可/);
    await login();
    assert.deepEqual(await draft('list'),[]);
    assert.equal((await db.query('select * from public.training_items')).rows.length,1);
    await db.exec('reset role;set role anon');
    await assert.rejects(draft('list'),/permission denied/);
  } finally { await db.close(); }
});

test('draft preview escapes labels, never accepts unreviewed rows or stale responses after logout',async()=>{
  const nodes={};
  const element=id=>nodes[id]??={querySelectorAll:()=>[],reset(){},replaceChildren(){this.innerHTML='';}};
  global.TrainingModel=model; global.TrainingSync=sync;
  global.confirm=()=>false;
  try {
    const ui=csv.createCSVImport({element,escapeHTML:s=>String(s).replaceAll('<','&lt;')});
    const id=model.uid();
    const sets=csv.parse(csv.example);
    sets[0].exercise='<script>';
    sets[1].review='要確認';
    let resolve,delay=false,commits=0;
    const request=async(user,path,opts)=>{
      assert.equal(user,'a');
      const p=JSON.parse(opts.body);
      if(p.p_action==='list') return commits ? [] : [{id,count:5,client:'abc',expires_at:new Date(),first_day:sample.date,last_day:sample.date}];
      if(p.p_action==='open') return delay ? new Promise(ok=>{resolve=ok;}) : {sets};
      assert.equal(path,'rpc/accept_workout_draft');
      assert.equal(p.p_batch,id);
      assert.equal(model.countSets(p.p_records[0]),4);
      commits++;
      return {added:1};
    };
    ui.setUser('a',request,async()=>({}));
    const inbox=element('draftList'),save=element('csvSave');
    const open=()=>inbox.onclick({target:{dataset:{open:id}}});
    await element('draftRefresh').onclick();
    assert.match(inbox.innerHTML,/確認/);
    await open();
    assert.match(element('csvRows').innerHTML,/&lt;script/);
    assert.ok(save.disabled);
    element('csvRows').onchange({target:{dataset:{check:'1'},checked:false}});
    assert.ok(!save.disabled);
    await save.onclick(); assert.equal(commits,0);
    global.confirm=()=>true;
    await save.onclick(); assert.equal(commits,1);
    assert.ok(element('csvPreview').hidden);
    delay=true;
    const pending=open();
    ui.setUser(null);
    resolve({sets}); await pending;
    assert.ok(element('csvPreview').hidden && element('draftInbox').hidden);
    assert.equal(element('csvRows').innerHTML,'');
  } finally {delete global.TrainingModel; delete global.TrainingSync; delete global.confirm;}
});
