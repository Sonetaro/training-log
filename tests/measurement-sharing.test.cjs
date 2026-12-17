const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('measurement reads require separate, current consent for this user, client and session', async () => {
  const db = new PGlite();
  const [alice,bob,client,second,app,appBob,session,other,bobSession,grant,grant2,grantBob] =
    Array.from({length:12}, () => crypto.randomUUID());
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth; create schema training_private;
      create table auth.users(id uuid primary key);
      create table auth.oauth_clients(id uuid primary key,deleted_at timestamptz);
      create table auth.oauth_consents(id uuid primary key,user_id uuid,client_id uuid,granted_at timestamptz,revoked_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid,oauth_client_id uuid,not_after timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select current_setting('app.claims')::jsonb$$;
      grant usage on schema public,auth,training_private to authenticated;
      insert into auth.users values ('${alice}'),('${bob}');
      insert into auth.oauth_clients(id) values ('${client}'),('${second}');
      insert into auth.oauth_consents values
        ('${grant}','${alice}','${client}',now(),null), ('${grant2}','${alice}','${second}',now(),null),
        ('${grantBob}','${bob}','${client}',now(),null);
      insert into auth.sessions values ('${app}','${alice}',null,null),('${appBob}','${bob}',null,null),
        ('${session}','${alice}','${client}',null),('${other}','${alice}','${second}',null),
        ('${bobSession}','${bob}','${client}',null);`);
    await db.exec(read('supabase/migrations/20261217044539_body_measurements.sql'));
    await db.exec(read('supabase/migrations/20261217045444_measurement_sharing.sql'));
    await db.exec(`insert into public.body_measurements(user_id,measured_on,weight_kg,body_fat_pct,muscle_kg) values
      ('${alice}','2026-12-01',65.25,null,null), ('${alice}','2026-12-31',64,15.2,50.05),
      ('${alice}','2027-01-01',63,null,null), ('${bob}','2026-12-01',71,null,null);`);
    const login = async (uid,session_id,client_id) => {
      await db.exec('reset role; set role authenticated');
      await db.query("select set_config('app.uid',$1,false),set_config('app.claims',$2,false)",
        [uid,JSON.stringify({session_id,client_id})]);
    };
    const share = async (id=null,allow=null) => (await db.query('select public.measurement_sharing($1,$2) as result',[id,allow])).rows[0].result;
    const get = async (start='2026-12-01',end='2026-12-31') =>
      (await db.query('select public.read_my_measurements($1,$2) as result',[start,end])).rows[0].result;
    await db.exec('set role anon');
    await assert.rejects(get(),/permission denied/);
    await assert.rejects(share(),/permission denied/);
    await login(alice,session,client);
    await assert.rejects(get(),/consent required/);
    await assert.rejects(share(grant,true),/Interactive session/);
    await login(alice,session);
    await assert.rejects(share(grant,true),/Interactive session/);
    await login(alice,app);
    assert.equal((await share()).filter(x=>x.enabled).length,0);
    await assert.rejects(share(grantBob,true),/Consent required/);
    await assert.rejects(db.query('select * from training_private.measurement_grants'),/permission denied/);
    assert.deepEqual((await share(grant,true)).filter(x=>x.enabled),[{client,consent:grant,enabled:true}]);
    await assert.rejects(get(),/consent required/);
    for (const ids of [[bob,bobSession,client],[alice,other,second],[alice,other,client],[bob,session,client]]) {
      await login(...ids);
      await assert.rejects(get(),/consent required/);
    }
    await login(alice,session,client);
    assert.deepEqual(await get(),[
      {date:'2026-12-01',weight_kg:65.25,body_fat_pct:null,muscle_kg:null},
      {date:'2026-12-31',weight_kg:64,body_fat_pct:15.2,muscle_kg:50.05},
    ]);
    assert.deepEqual(await get('2026-12-02','2026-12-02'),[]);
    assert.equal((await db.query('select * from public.body_measurements')).rows.length,0);
    for (const args of [[null,'2026-12-01'],['2026-12-01','2027-01-01'],['2026-12-02','2026-12-01']]) {
      await assert.rejects(get(...args),/31 days/);
    }
    await login(alice,app);
    await share(grant,false);
    await login(alice,session,client);
    await assert.rejects(get(),/consent required/);
    await login(alice,app);
    await share(grant,true);
    await login(alice,session,client);
    for (const sql of [
      "update auth.sessions set not_after=now() - interval '1 hour' where oauth_client_id is not null",
      "update auth.sessions set not_after=null; update auth.oauth_clients set deleted_at=now()",
      "update auth.oauth_clients set deleted_at=null; update auth.oauth_consents set revoked_at=now()",
      "update auth.oauth_consents set revoked_at=null, granted_at=granted_at+interval '1 minute'",
    ]) {
      await db.exec('reset role; '+sql+'; set role authenticated');
      await assert.rejects(get(),/consent required/);
    }
    await login(alice,app);
    assert.equal((await share()).some(x=>x.enabled),false);
  } finally { await db.close(); }
});

test('MCP isolates body queries from workouts and only returns approved fields',async () => {
  const tools = {};
  let answer, call;
  const supabase = { rpc:async (name,args)=>{ call={name,args}; return answer; } };
  const source = require('node:module').stripTypeScriptTypes(read('supabase/functions/training-log/index.ts').replace(/^import .*$/gm,''));
  let serve;
  vm.runInNewContext(source,{
    Deno:{serve:fn=>{serve=fn;}},pipeline:(_,fn)=>fn,withOAuthProtectedResource(){},withSupabase(){},
    z:{strictObject:obj=>obj,iso:{date(){}}},
    McpServer:class { registerTool(name,info,fn){tools[name]={info,fn};} },
    createMcpHandler:setup=>{setup();return {fetch:async()=>new Response()};},
  });
  const response = await serve({},{supabase});
  assert.equal(response.headers.get('Cache-Control'),'private, no-store');
  const {info,fn} = tools.read_my_measurements;
  assert.deepEqual(Object.keys(info.inputSchema),['from','to']);
  assert.equal(info.annotations.readOnlyHint,true);
  const dates={from:'2026-12-01',to:'2026-12-31'};
  assert.equal((await fn({...dates,to:'2027-01-01'})).isError,true);
  assert.equal(call,undefined);
  answer={error:{code:'42501',message:'secret'}};
  assert.match((await fn(dates)).content[0].text,/共有/);
  answer={data:[{date:dates.from,weight_kg:65,body_fat_pct:0,muscle_kg:null,user_id:'secret'}]};
  const result=JSON.parse((await fn(dates)).content[0].text);
  assert.equal(call.name,'read_my_measurements');
  assert.deepEqual(Object.keys(call.args),['p_from','p_to']);
  assert.deepEqual(result.measurements,[{date:dates.from,weight_kg:65,body_fat_pct:0,muscle_kg:null}]);
  answer={data:[]};
  assert.deepEqual(JSON.parse((await tools.read_my_workouts.fn(dates)).content[0].text),{...dates,sets:[]});
  assert.equal(call.name,'read_my_workouts');
  answer={data:[{bodyweight:true,kg:-20,reps:8},{bodyweight:true,kg:5,reps:6},{bodyweight:false,kg:40,reps:10}]};
  assert.deepEqual(JSON.parse((await tools.read_my_workouts.fn(dates)).content[0].text).sets,[
    {bodyweight:true,assistance_kg:20,reps:8},{bodyweight:true,kg:5,reps:6},{bodyweight:false,kg:40,reps:10}
  ]);
});

test('the connected user can explicitly opt in and stop sharing without revoking workouts',async () => {
  const review=require('../review.js');
  class Element {
    children=[];
    append(...items){this.children.push(...items);}
    set textContent(value){this.label=value;this.children=[];}
    get textContent(){return this.label;}
    showModal(){this.open=true;}
    scrollIntoView(){}
  }
  global.document={createElement:()=>new Element()};
  const elements={};
  const element=id=>elements[id] ||= new Element();
  let allowed=false, confirmed=false, revoked=false;
  global.confirm=()=>confirmed;
  const updates=[];
  try {
    const oauth=()=>({
      listGrants:async()=>({data:[{client:{id:'client',name:'Test'}}]}),
      revokeGrant:async()=>{revoked=true;return {};},
    });
    const request=async(user,route,opts)=>{
      assert.equal(user,'alice');
      assert.equal(route,'rpc/measurement_sharing');
      const body=JSON.parse(opts.body);
      if ('p_allow' in body){
        assert.equal(body.p_consent,'grant');
        updates.push(body.p_allow);
        allowed=body.p_allow;
      }
      return [{client:'client',consent:'grant',enabled:allowed}];
    };
    const ui=review.create({element,owner:()=>'alice',oauth,request,config:{url:'https://example.test'}});
    element('bodySharing').onclick();
    assert.equal(element('cloudDialog').open,true);
    await element('connections').ontoggle();
    const toggle=()=>element('grants').children[0].children[1].children[0];
    assert.match(toggle().textContent,/許可/);
    await toggle().onclick();
    assert.deepEqual(updates,[]);
    confirmed=true;
    await toggle().onclick();
    assert.match(toggle().textContent,/停止/);
    await toggle().onclick();
    assert.deepEqual(updates,[true,false]);
    assert.equal(revoked,false);
    const stale=toggle();
    ui.reset();
    await stale.onclick();
    assert.deepEqual(updates,[true,false]);
    assert.equal(element('grants').children.length,0);
  } finally { delete global.document; delete global.confirm; }
});
