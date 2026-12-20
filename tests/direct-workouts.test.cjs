const test=require('node:test');
const assert=require('node:assert/strict');
const {PGlite,toolsFor,setup}=require('./oauth-helper.cjs');
const migration=require('node:fs').readFileSync(__dirname+'/../supabase/migrations/20261220113553_direct_workout_import.sql','utf8');

test('direct workout imports require independent consent and a fresh, matching one-time preview',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  const {alice,bob,login,oauth,rpc,client,other,grant,session2,bobGrant,bobSession}=await setup(db);
  const access=(id=null,allow=null)=>rpc('workout_write_access($1,$2)',[id,allow]);
  const preview=rows=>rpc('preview_workouts($1)',[JSON.stringify(rows)]);
  const add=(ticket,rows,ok=true)=>rpc('add_workouts($1,$2,$3)',[ticket,ok,JSON.stringify(rows)]);
  const sample={date:'2025-01-03',session:1,exercise:'懸垂',set:1,load_type:'assisted',kg:12.5,reps:6};
  const sets=[sample,{...sample,set:2,time:'11:00'},{...sample,set:3,load_type:'added'},
    {...sample,load_type:'bodyweight',kg:0,set:4},{...sample,session:2,exercise:'プレス',load_type:'weight'}];
  await login();
  await rpc('import_draft_access($1,true)',[grant]);
  await oauth();
  const old=JSON.stringify([{...Object.fromEntries(Object.entries(sample).map(([k,v])=>[k,String(v)])),time:'',review:''}]);
  const send=()=>rpc("workout_draft('send',null,$1)",[old]);
  await send();
  await db.exec('reset role;'+migration);
  await oauth();
  await assert.rejects(send(),/retired/);
  await assert.rejects(rpc("save_training_item('record:example',null,0)"),/Read only/);
  await assert.rejects(preview(sets),/consent/);
  await assert.rejects(access(grant,true),/Session/);
  await login();
  await assert.rejects(rpc('import_draft_access($1,true)',[grant]),/retired/);
  const [draft]=await rpc("workout_draft('list')");
  assert.equal((await rpc("workout_draft('open',$1)",[draft.id])).sets.length,1);
  assert.ok((await rpc("workout_draft('discard',$1)",[draft.id])).discarded);
  assert.ok((await access()).every(x=>!x.enabled));
  await assert.rejects(access(bobGrant,true),/Consent/);
  await access(grant,true);
  await assert.rejects(preview(sets),/Session/);
  for(const who of [[bob,bobSession,client],[alice,session2,other]]){
    await login(...who); await assert.rejects(preview(sets),/consent/);
  }
  await oauth();
  const tools=await toolsFor(async(name,p)=>{
    try {
      if(name==='preview_workouts') return {data:await preview(p.p_sets)};
      assert.equal(name,'add_workouts');
      return {data:await add(p.p_ticket,p.p_sets,p.p_confirmed)};
    } catch(error){return {error};}
  });
  assert.ok(!tools.send_my_workout_draft);
  const plan=tools.preview_my_workouts,apply=tools.add_my_workouts;
  assert.equal(apply.info.annotations.readOnlyHint,false);
  for(const bad of [[],Array(101).fill(sample),[{...sample,kg:null}],[{...sample,kg:-1}],
    [{...sample,user_id:bob}],[sample,sample],[{...sample,set:2}],[{...sample,kg:undefined}],[{...sample,date:'2025-02-30'}]])
    await assert.rejects(preview(bad));
  const parse=async output=>JSON.parse((await output).content[0].text);
  const first=await preview(sets);
  const {ticket,count}=await parse(plan.run({sets}));
  assert.ok((await add(first.ticket,sets)).changed);
  const sibling=crypto.randomUUID();
  await db.exec('reset role');
  await db.query('insert into auth.sessions values($1,$2,$3,null)',[sibling,alice,client]);
  await login(alice,sibling,client);
  assert.ok((await add(ticket,sets)).changed);
  await oauth();
  assert.equal(count,5);
  assert.throws(()=>apply.run({ticket,sets,confirmed:false}));
  await assert.rejects(add(ticket,sets,false),/Confirmation/);
  assert.ok((await add(ticket,[sample])).changed);
  await login();
  assert.equal((await db.query('select * from public.training_items')).rows.length,0);
  await oauth();
  const params={ticket,sets,confirmed:true};
  const result=await parse(apply.run(params));
  assert.equal(result.sets,5);
  assert.equal(result.added,2);
  assert.match(result.message,/取り込み履歴/);
  assert.ok((await apply.run(params)).isError);
  assert.equal((await preview(sets)).ticket,null);
  const extra={...sample,exercise:'別種目'};
  const mixed=await preview([...sets,extra]);
  assert.equal(mixed.excluded.length,5);
  assert.deepEqual(mixed.sets,[extra]);
  const saved=await rpc("read_my_workouts('2025-01-03','2025-01-03')");
  assert.deepEqual(saved.map(s=>s.kg),[-12.5,-12.5,12.5,undefined,12.5]);
  assert.ok(!saved[0].time);
  assert.match(saved[1].time,/11:00/);
  await login();
  const [{item_key,payload}]=(await db.query('select * from public.training_items order by item_key')).rows;
  assert.ok(!('cycleStep' in payload));
  payload.exercises[0].sets[0].r='9';
  await rpc('save_training_item($1,$2,1)',[item_key,JSON.stringify(payload)]);
  await oauth();
  assert.ok((await add(mixed.ticket,[...sets,extra])).changed);
  await login();
  assert.deepEqual(await rpc("import_workouts('undo',$1)",[ticket]),{removed:1,kept:1});
  await oauth();
  const expired=await preview([extra]);
  await db.exec("reset role; update training_private.workout_checks set expires_at=now()-interval '1 minute'; set role authenticated");
  assert.ok((await add(expired.ticket,[extra])).changed);
  const last=await preview([extra]);
  await login();await access(grant,false);await oauth();
  await assert.rejects(add(last.ticket,[extra]),/consent/);
  await login();await access(grant,true);await oauth();
  assert.ok((await add(last.ticket,[extra])).changed);
  await db.exec("reset role; update auth.oauth_consents set granted_at=now()+interval '1 second'; set role authenticated");
  await assert.rejects(preview([extra]),/consent/);
  await assert.rejects(db.query('select * from training_private.workout_checks'),/permission denied/);
  await db.exec('reset role; set role anon');
  await assert.rejects(preview([extra]),/permission denied/);
});
