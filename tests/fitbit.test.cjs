const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {setup,PGlite}=require('./oauth-helper.cjs');
const read=file=>fs.readFileSync(__dirname+'/../supabase/'+file,'utf8');

test('Fitbit pilot, per-session and per-consent permissions, isolation and removal',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  const {alice,bob,app,bobApp,session,session2,other,client,grant,bobGrant,bobSession,login,rpc}=await setup(db);
  // Only the test database uses a stand-in for Vault.
  await db.exec(`reset role; grant usage on schema training_private to service_role;
    alter table auth.users add email_confirmed_at timestamptz default now(),add banned_until timestamptz,add deleted_at timestamptz;
    create table training_private.invite_roles(user_id uuid primary key,role text);
    create schema vault;
    create table vault.secrets(id uuid default gen_random_uuid() primary key,secret text);
    create view vault.decrypted_secrets as select id,secret as decrypted_secret from vault.secrets;
    create function vault.create_secret(text) returns uuid language sql as $$insert into vault.secrets(secret) values($1) returning id$$;
    create function vault.update_secret(uuid,text) returns void language sql as $$update vault.secrets set secret=$2 where id=$1$$;`);
  await db.query("insert into training_private.invite_roles values($1,'owner'),($2,'inviter')",[alice,bob]);
  await db.exec(read('migrations/20261219141419_fitbit_connections.sql'));
  const call=(user,sid,cid)=>(action,args={})=>rpc('fitbit_action($1,$2,$3,$4,$5::jsonb)',[user,sid,cid,action,JSON.stringify(args)]);
  const owner=call(alice,app,null),chat=call(alice,session,client),friend=call(bob,bobApp,null);
  await login(bob,bobApp);
  assert.equal(await rpc('fitbit_available()'),false);
  await login();
  assert.equal(await rpc('fitbit_available()'),true);
  await assert.rejects(owner('read'),/permission denied/);
  await db.exec('reset role;set role service_role');
  assert.equal((await friend('status')).error,'forbidden');
  assert.equal((await call(alice,bobApp,null)('read')).error,'unauthorized');
  assert.equal((await call(alice,session,null)('status')).error,'unauthorized');
  const args={token:'fake-alice',sleep:true,vitals:true};
  assert.ok((await owner('connect',args)).ok);
  assert.equal((await owner('connect',args)).error,'connected');
  assert.equal(JSON.stringify(await owner('status')).includes(args.token),false);
  assert.equal((await chat('read')).error,'sharing');
  assert.equal((await owner('share',{consent:bobGrant,enabled:true})).error,'invalid');
  const share=enabled=>owner('share',{consent:grant,enabled});
  await share(true);
  const result=await chat('read');
  assert.equal(result.token,args.token);
  assert.equal((await chat('disconnect')).error,'sharing');
  assert.equal((await call(alice,session2,other)('read')).error,'sharing');
  await share(false);
  assert.equal((await chat('finish',{version:result.version})).error,'sharing');
  await share(true);
  await db.exec('reset role');
  await db.query("update auth.oauth_consents set granted_at=granted_at+interval '1 second' where id=$1",[grant]);
  await db.query('insert into training_private.fitbit_access values($1)',[bob]);
  await db.exec('set role service_role');
  assert.equal((await chat('read')).error,'sharing');
  await friend('connect',{...args,token:'fake-bob'});
  await friend('share',{consent:bobGrant,enabled:true});
  assert.equal((await call(bob,bobSession,client)('read')).token,'fake-bob');
  await owner('disconnect');
  await owner('connect',args);
  assert.equal((await owner('finish',{version:result.version})).error,'disconnected');
  await owner('disconnect');
  await db.exec('reset role');
  assert.deepEqual((await db.query('select secret from vault.secrets')).rows,[{secret:'fake-bob'}]);
  await db.query('delete from training_private.fitbit_access where user_id=$1',[bob]);
  assert.equal((await db.query('select * from vault.secrets')).rows.length,0);
});

test('Google OAuth, local wake date, pagination, limited scopes and revocation',async()=>{
  let handler,chat=false,revoked=false,vitals=true;
  const date={year:2026,month:12,day:19};
  const urls=[];
  const fetch=async url=>{
    if(String(url).endsWith('/token'))return Response.json({access_token:'private',refresh_token:'refresh',scope:'https://www.googleapis.com/auth/googlehealth.sleep.readonly'});
    urls.push(url);
    const sleep={interval:{endTime:'2026-12-18T21:00:00Z',endUtcOffset:'32400s'},summary:{minutesAsleep:'400',stagesSummary:[{type:'REM',minutes:'72'}]}};
    if(url.pathname.includes('/sleep/')) return Response.json(url.searchParams.has('pageToken')?
      {dataPoints:[{sleep:{...sleep,summary:{minutesAsleep:'20'}}}]}:{dataPoints:[{sleep}],nextPageToken:'second'});
    return Response.json({dataPoints:[{dailyRestingHeartRate:{date,beatsPerMinute:'56'},dailyHeartRateVariability:{date,averageHeartRateVariabilityMilliseconds:42}}]});
  };
  const rpc=async (_,q)=>({data:q.p_action==='finish'&&revoked?{error:'sharing'}:{token:'refresh',version:1,sleep:true,vitals}});
  let sub='me';
  const vars={FITBIT_PERSONAL_USER_ID:'me',FITBIT_GOOGLE_CLIENT_ID:'shared.apps.googleusercontent.com',
    FITBIT_GOOGLE_CLIENT_SECRET:'fake-shared',FITBIT_PERSONAL_GOOGLE_CLIENT_ID:'personal.apps.googleusercontent.com',
    FITBIT_PERSONAL_GOOGLE_CLIENT_SECRET:'fake-personal'};
  const getClaims=async()=>({data:{claims:{role:'authenticated',session_id:'session',sub,client_id:chat?'app':null}}});
  const context=vm.createContext({fetch,URL,URLSearchParams,Response,AbortSignal,createClient:()=>({rpc,auth:{getClaims}}),
    Deno:{env:{get:k=>vars[k]},serve:f=>handler=f}});
  for(const f of ['health','index'])vm.runInContext(require('node:module').stripTypeScriptTypes(read('functions/fitbit/'+f+'.ts').replace(/^import .*$/gm,'').replace(/^export /gm,'')),context);
  const send=async(action,extra={})=>(await handler(new Request('https://example.org',{method:'POST',headers:{authorization:'Bearer mocked'},body:JSON.stringify({action,from:'2026-12-19',to:'2026-12-19',...extra})}))).json();
  assert.equal((await handler(new Request('https://example.org',{method:'POST'}))).status,401);
  const u=new URL((await send('authorize',{state:'a'.repeat(43),challenge:'b'.repeat(43)})).url);
  assert.equal(u.searchParams.get('client_id'),vars.FITBIT_PERSONAL_GOOGLE_CLIENT_ID);
  sub='friend';
  const other=await send('authorize',{state:'a'.repeat(43),challenge:'b'.repeat(43),user_id:'me',sub:'me'});
  assert.equal(new URL(other.url).searchParams.get('client_id'),vars.FITBIT_GOOGLE_CLIENT_ID);
  sub='me';
  vars.FITBIT_PERSONAL_GOOGLE_CLIENT_SECRET='';
  assert.equal((await send('authorize')).error,'setup');
  vars.FITBIT_PERSONAL_GOOGLE_CLIENT_SECRET='fake-personal';
  assert.equal(u.searchParams.get('code_challenge_method'),'S256');
  assert.equal(u.searchParams.get('access_type'),'offline');
  assert.equal(u.searchParams.get('client_secret'),null);
  assert.deepEqual(await send('connect',{code:'x',verifier:'z'.repeat(43)}),{ok:true,sleep:true,vitals:false});
  assert.equal((await send('read')).error,'forbidden');
  assert.deepEqual(await send('check'),{days:1,sleepDays:1,heartDays:0,hrvDays:0});
  assert.equal(urls.length,2);
  assert.match(urls[0].searchParams.get('filter'),/civil_end_time < "2026-12-20"/);
  chat=true;
  assert.equal((await send('share')).error,'forbidden');
  assert.equal((await send('read',{from:'2026-11-18'})).error,'invalid');
  assert.deepEqual((await send('read')).days,[{date:'2026-12-19',sleep_minutes:420,rem_minutes:72}]);
  const rows=await context.readDays('fake','2026-12-19','2026-12-19',{sleep:false,vitals:true});
  assert.deepEqual(JSON.parse(JSON.stringify(rows)),[{date:'2026-12-19',resting_bpm:56,hrv_rmssd_ms:42}]);
  revoked=true;
  assert.deepEqual(await send('read'),{error:'sharing'});
});

test('only eligible MCP sessions discover Fitbit and calls use the current bearer',async()=>{
  let serve,eligible=false,calls=0;
  const tools={};
  const src=require('node:module').stripTypeScriptTypes(read('functions/training-log/index.ts').replace(/^import .*$/gm,''));
  vm.runInNewContext(src,{
    registerCharts:require('./chart-helper.cjs').registerCharts,
    crypto,z:require('zod').z,Deno:{serve:f=>{serve=f;},env:{get:()=> 'https://example.org'}},
    pipeline:(_,f)=>f,withOAuthProtectedResource(){},withSupabase(){},AbortSignal,
    fetch:async (url,opt)=>{
      assert.equal(opt.headers.Authorization,'Bearer example');
      assert.equal(JSON.parse(opt.body).action,'read');
      calls++;
      return Response.json({days:[]});
    },
    McpServer:class { registerResource(){} registerTool(name,info,fn){tools[name]=fn;} },
    createMcpHandler:setup=>{setup();return {fetch:async()=>new Response()};},
  });
  const discover=()=>serve({headers:new Headers({authorization:'Bearer example'})},{supabase:{rpc:async name=>({data:name==='fitbit_available'&&eligible})}});
  await discover();
  assert.equal(tools.read_my_fitbit,undefined);
  eligible=true;
  await discover();
  await tools.read_my_fitbit({from:'2026-01-01',to:'2026-02-01'});
  assert.equal(calls,0);
  await tools.read_my_fitbit({from:'2026-01-01',to:'2026-01-31'});
  assert.equal(calls,1);
});

test('callback rejects mismatched state and different app accounts before token exchange',async()=>{
  const result={};
  let owner='alice',calls=0;
  const context=vm.createContext({URL,URLSearchParams,window:{},document:{getElementById:()=>result},
    location:{pathname:'/fitbit.html',search:'?state=invalid&code=example'},history:{replaceState(){}},
    sessionStorage:{getItem:()=>JSON.stringify({owner,state:'valid',at:Date.now()}),removeItem(){}},
    supabase:{createClient:()=>({auth:{getSession:async()=>({data:{session:{user:{id:'alice'}}}})}})},
    fetch:async()=>{calls++;return Response.json({ok:true});}});
  context.window.top=context.window;
  vm.runInContext(fs.readFileSync(__dirname+'/../fitbit.js','utf8'),context);
  context.TrainingCloudConfig={url:'https://example.org'};
  const complete=()=>vm.runInContext('TrainingFitbit.complete()',context);
  await complete();
  assert.equal(calls,0);
  owner='bob'; context.location.search='?state=valid&code=example';
  await complete();
  assert.equal(calls,0);
  owner='alice';
  await complete();
  assert.equal(calls,1);
});
