const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const config = require('../config.js');

const vm = require('node:vm');
const model = require('../model.js');
const read = name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');
async function toolsFor(rpc) {
  const tools = {};
  let serve;
  const src = require('node:module').stripTypeScriptTypes(read('supabase/functions/training-log/index.ts').replace(/^import .*$/gm,''));
  vm.runInNewContext(src,{
    registerCharts:require('./chart-helper.cjs').registerCharts,
    crypto,z:require('zod').z,Deno:{serve:f=>{serve=f;}},pipeline:(_,f)=>f,withOAuthProtectedResource(){},withSupabase(){},
    McpServer:class { registerResource(){} registerTool(name,info,fn){tools[name]={info,run:args=>fn(info.inputSchema.parse(args))};} },
    createMcpHandler:setup=>{setup();return {fetch:async()=>new Response()};},
  });
  await serve({},{supabase:{rpc}});
  return tools;
}

test('menu MCP uses scoped access, exact previews, single-use confirmation and revision checks',async()=>{
  const [app,client,other,grant,grant2,session,session2,bobSession,bobGrant]=Array.from({length:9},()=>crypto.randomUUID());
  const db = new PGlite();
  const alice = '11111111-1111-4111-8111-111111111111';
  const bob = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$; grant usage on schema public, auth to authenticated, anon, service_role;");
    await db.query('insert into auth.users(id) values ($1), ($2)', [alice, bob]);
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261208092114_training_sync.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261210070717_training_program_cycle.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261211082649_personal_rotations.sql'), 'utf8'));
    await db.exec(`create function auth.jwt() returns jsonb language sql stable as $$select current_setting('app.claims')::jsonb$$;
      create table auth.oauth_clients(id uuid primary key,deleted_at timestamptz);
      create table auth.oauth_consents(id uuid primary key,user_id uuid,client_id uuid,granted_at timestamptz,revoked_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid,oauth_client_id uuid,not_after timestamptz);`);
    for(const id of [client,other]) await db.query('insert into auth.oauth_clients(id) values($1)',[id]);
    for(const row of [[grant,alice,client],[grant2,alice,other],[bobGrant,bob,client]])
      await db.query('insert into auth.oauth_consents values($1,$2,$3,now(),null)',row);
    for(const row of [[app,alice,null],[session,alice,client],[session2,alice,other],[bobSession,bob,client]])
      await db.query('insert into auth.sessions values($1,$2,$3,null)',row);
    await db.exec(read('supabase/migrations/20261211132907_restrict_oauth_to_workout_reads.sql'));
    await db.exec(read('supabase/migrations/20261217103259_chatgpt_menu_editing.sql'));
    await db.exec(read('supabase/migrations/20261217112435_linked_menu_access.sql'));
    const login=async (user=alice,session_id=app,client_id=null)=>{
      await db.exec('reset role; set role authenticated');
      await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('app.claims',$2,false)",[user,JSON.stringify({client_id,session_id})]);
    };
    const oauth=()=>login(alice,session,client);
    const rpc=async (sql,params=[])=>(await db.query('select public.'+sql+' as result',params)).rows[0].result;
    const access=(id=null,allow=null)=>rpc('menu_edit_access($1,$2)',[id,allow]);
    const chat=({p_action='read',p_revision=null,p_menu=null,p_proposal=null}={})=>
      rpc('chat_menu($1,$2,$3::jsonb,$4)',[p_action,p_revision,p_menu && JSON.stringify(p_menu),p_proposal]);
    const tools=await toolsFor(async (name,args)=>{
      assert.equal(name,'chat_menu');
      try { return {data:await chat(args)}; } catch(error) { return {error}; }
    });
    assert.deepEqual(Object.keys(tools).sort(),[
      'apply_my_menu','preview_my_menu','read_my_measurements','read_my_menu','read_my_workouts','show_my_training_chart'
    ]);
    assert.equal(tools.read_my_menu.info.annotations.readOnlyHint,true);
    assert.match(tools.read_my_workouts.info.description,/read_my_menu.*推測しない/);
    assert.match(tools.read_my_menu.info.description,/preview_my_menu/);
    const call=async (name,args={})=>{
      const r=await tools[name].run(args);
      if (r.isError) throw Error(r.content[0].text);
      return JSON.parse(r.content[0].text);
    };
    const readPlan=()=>call('read_my_menu');
    const preview=p=>call('preview_my_menu',p);
    const apply=proposal_id=>call('apply_my_menu',{proposal_id,confirmed:true});
    assert.ok(tools.apply_my_menu.info.annotations.destructiveHint);
    await db.exec('set role anon');
    await assert.rejects(chat(),/permission denied/);
    await assert.rejects(access(),/permission denied/);
    await login();
    await assert.rejects(chat(),/Menu access required/);
    assert.ok((await access()).every(x=>!x.enabled));
    await assert.rejects(access(bobGrant,true),/Consent required/);
    const rec={id:'kept',date:'2026-12-01',mode:'A',exercises:[{name:'懸垂',bodyweight:true,sets:[{w:'',r:'6'}]}]};
    await rpc("save_training_item('record:kept',$1::jsonb,0)",[JSON.stringify(rec)]);
    await oauth();
    await assert.rejects(readPlan(),/連携内容を確認/);
    await assert.rejects(access(grant,true),/Interactive session/);
    await login();
    assert.deepEqual((await access(grant,true)).filter(g=>g.enabled),[{client,consent:grant,enabled:true}]);
    await oauth();
    const current=await readPlan();
    assert.equal(current.revision,0);
    assert.deepEqual(current.rotation,config.cycle);
    for(const m of current.menus){
      assert.equal(m.label,config.menus[m.id].label);
      assert.deepEqual(m.exercises,config.menus[m.id].exercises.map(([name,sets,bw])=>({name,sets,bodyweight:bw??model.isBodyweight({name})})));
    }
    const plan={revision:0,rotation:['A','new1','A'],menus:[
      {id:'A',label:'上半身',exercises:[{name:'懸垂',sets:4,bodyweight:true,assistance_kg:12.5}]},
      {id:'new1',label:'下半身',exercises:[{name:'スクワット',sets:3,bodyweight:false}]},
    ]};
    await assert.rejects(preview({...plan,user_id:bob}));
    await assert.rejects(preview({...plan,rotation:['C']}));
    await assert.rejects(preview({...plan,menus:[plan.menus[0],plan.menus[0]]}));
    const invalid=structuredClone(plan);
    invalid.menus[1].exercises[0].assistance_kg=1;
    await assert.rejects(preview(invalid));
    const first=await preview(plan);
    assert.deepEqual(first.rotation_after,['上半身','下半身','上半身']);
    assert.equal(first.changed_menus.filter(m=>!m.after).length,2);
    assert.deepEqual(await readPlan(),current);
    const next=await preview(plan);
    await assert.rejects(apply(first.proposal_id),/期限切れ/);
    await assert.rejects(call('apply_my_menu',{proposal_id:next.proposal_id,confirmed:false}));
    await assert.rejects(call('apply_my_menu',{proposal_id:next.proposal_id,confirmed:true,menus:[]}));
    for (const ids of [[bob,bobSession,client],[alice,session2,other],[alice,session2,client],[bob,session,client]]) {
      await login(...ids);
      await assert.rejects(chat(),/Menu access/);
      await assert.rejects(apply(next.proposal_id),/連携内容を確認/);
    }
    await oauth();
    await login();await access(grant,true);await oauth();
    assert.equal((await apply(next.proposal_id)).revision,1);
    await assert.rejects(apply(next.proposal_id),/期限切れ/);
    const updated=await readPlan();
    assert.equal(updated.menus[0].exercises[0].assistance_kg,12.5);
    assert.match(updated.rotation[1],/^M[0-9a-f]{32}$/);
    await assert.rejects(preview(plan),/別の端末/);
    const pending=await preview(updated);
    await login();
    const items=(await db.query('select * from public.training_items order by item_key')).rows;
    assert.equal(items.length,2);
    assert.ok(model.validMenus(items[0].payload));
    assert.deepEqual(items[1].payload,rec);
    assert.equal(items[1].revision,1);
    await rpc("save_training_item('menus',$1::jsonb,1)",[JSON.stringify(config.menus)]);
    await oauth();
    await assert.rejects(apply(pending.proposal_id),/別の端末/);
    for(const item of [['x',3,false,10],['x',2,true,0],['x',1,true,1000],['x',1,true,2,42],['x',0,true],['x',3],['x',3,true,'1'],[' ',2,true]]) {
      await assert.rejects(chat({p_action:'preview',p_revision:2,p_menu:{rotation:['A'],A:{label:'A',exercises:[item]}}}),/Invalid menu/);
    }
    await assert.rejects(rpc("save_training_item('record:kept',null,1)"),/Read only/);
    const timed=await preview({...plan,revision:2});
    await db.exec("reset role; update training_private.menu_grants set expires_at=now()-interval '1 second';set role authenticated");
    await assert.rejects(apply(timed.proposal_id),/期限切れ/);
    const revoked=await preview({...plan,revision:2});
    await login();
    await assert.rejects(access(grant,false),/Menu sharing follows connection/);
    await db.exec("reset role;update auth.oauth_consents set revoked_at=now();set role authenticated");
    await oauth();
    await assert.rejects(apply(revoked.proposal_id),/連携内容を確認/);
    await db.exec("reset role;update auth.oauth_consents set revoked_at=null,granted_at=granted_at+interval '1 minute';set role authenticated");
    await assert.rejects(chat(),/Menu access/);
    await login();await access(grant,true);await oauth();
    await assert.rejects(apply(revoked.proposal_id),/期限切れ/);
    await db.exec("reset role;update auth.oauth_consents set granted_at=granted_at+interval '1 minute';set role authenticated");
    await assert.rejects(chat(),/Menu access/);
  } finally { await db.close(); }
});
