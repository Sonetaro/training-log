const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const callback = 'https://chatgpt.com/connector/oauth/test';
async function consentPage({client, rpc, approve, automatic=false, redirect=callback+'?code=example'}) {
  const nodes = {};
  const el = id => nodes[id] ||= {hidden:true,value:'',focus(){}};
  const id = crypto.randomUUID(), user = {id:'owner',email:'test@example.invalid'};
  const page = {el,approvals:0};
  const auth = {
    signInWithOtp:async()=>({}),
    verifyOtp:async()=>({data:{session:{user}}}),
    oauth:{
      getAuthorizationDetails:async()=>({data:automatic ? {redirect_url:redirect} :
        {user,client:{id:client,name:'Test'},authorization_id:id,redirect_uri:callback}}),
      approveAuthorization:async()=>{
        page.approvals++;
        await approve?.();
        return {data:{redirect_url:redirect}};
      },
      denyAuthorization:async()=>({data:{redirect_url:callback+'?error=access_denied'}})
    }
  };
  const window={};window.top=window;
  vm.runInNewContext(read('consent.js'),{
    window,URLSearchParams,URL,document:{getElementById:el},setTimeout(){},
    location:{search:'?authorization_id='+id,replace:url=>{page.redirect=url;}},
    TrainingCloudConfig:{},supabase:{createClient:()=>({auth,rpc})}
  });
  const event={preventDefault(){}};
  el('email').value=user.email;
  await el('login').onsubmit(event);
  await el('verify').onsubmit(event);
  return page;
}

test('measurement reads require current consent for this user, client and session', async () => {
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
    // Drive the actual consent page against the local database. OAuth approval
    // creates a new consent. No measurements may be read before that step.
    await db.exec('reset role');
    await db.query('delete from auth.oauth_consents where id=$1',[grant]);
    await login(alice,app);
    const page = await consentPage({
      client,
      rpc:async(name,params)=>{
        if (name==='menu_edit_access') {
          assert.deepEqual({...params},{p_consent:grant,p_allow:true});
          return {data:[{client,consent:grant,enabled:true}]};
        }
        assert.equal(name,'measurement_sharing');
        return {data:await share(params.p_consent,params.p_allow)};
      },
      approve:async()=>{
        await db.exec('reset role');
        await db.query('insert into auth.oauth_consents values ($1,$2,$3,now(),null)',[grant,alice,client]);
        await login(alice,app);
      }
    });
    assert.equal(page.el('shareMeasurements').checked,true);
    assert.deepEqual((await share()).filter(x=>x.enabled),[]);
    await page.el('allow').onclick();
    assert.equal(page.redirect,callback+'?code=example');
    assert.deepEqual((await share()).filter(x=>x.enabled),[{client,consent:grant,enabled:true}]);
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
    z:require('zod').z,
    registerCharts:require('./chart-helper.cjs').registerCharts,
    McpServer:class { registerResource(){} registerTool(name,info,fn){tools[name]={info,fn};} },
    createMcpHandler:setup=>{setup();return {fetch:async()=>new Response()};},
  });
  const response = await serve({},{supabase});
  assert.equal(response.headers.get('Cache-Control'),'private, no-store');
  const {info,fn} = tools.read_my_measurements;
  assert.deepEqual(Object.keys(info.inputSchema.shape),['from','to']);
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
  let writing=false, allowed=false, confirmed=false, revoked=false, editing=false;
  global.confirm=()=>confirmed;
  const updates=[];
  try {
    const oauth=()=>({
      listGrants:async()=>({data:[{client:{id:'client',name:'Test'}}]}),
      revokeGrant:async()=>{revoked=true;return {};},
    });
    const request=async(user,route,opts)=>{
      assert.equal(user,'alice');
      if (route==='rpc/workout_write_access') {
        const params=JSON.parse(opts.body);
        if ('p_allow' in params) {
          assert.deepEqual(params,{p_consent:'grant',p_allow:!writing});
          writing=params.p_allow;
        }
        return [{client:'client',consent:'grant',enabled:writing}];
      }
      if (route==='rpc/menu_edit_access') {
        const params=JSON.parse(opts.body);
        if ('p_allow' in params) {
          assert.deepEqual(params,{p_consent:'grant',p_allow:!editing});
          editing=params.p_allow;
        }
        return [{client:'client',consent:'grant',enabled:editing}];
      }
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
    element('connections').open=true;
    await element('connections').ontoggle();
    const toggle=()=>element('grants').children[0].children[2].children[0];
    assert.match(toggle().textContent,/許可/);
    await toggle().onclick();
    assert.deepEqual(updates,[]);
    confirmed=true;
    await toggle().onclick();
    assert.match(toggle().textContent,/停止/);
    await toggle().onclick();
    assert.deepEqual(updates,[true,false]);
    assert.equal(revoked,false);
    const menuToggle=()=>element('grants').children[0].children[2].children[1];
    assert.ok(!element('review').open && !element('cloudDialog').open);
    await element('connections').ontoggle();
    assert.equal(menuToggle().textContent,'連携内容を確認');
    confirmed=false;
    await menuToggle().onclick();
    assert.equal(editing,false);
    confirmed=true;
    await menuToggle().onclick();
    assert.equal(editing,true);
    assert.deepEqual(element('grants').children[0].children[2].children.map(b=>b.textContent),
      ['体組成の共有を許可','記録の追加を許可','接続を解除']);
    confirmed=false;
    await menuToggle().onclick();
    assert.equal(writing,false);
    confirmed=true;
    await menuToggle().onclick();
    assert.equal(writing,true);
    assert.equal(menuToggle().textContent,'記録の追加を停止');
    await menuToggle().onclick();
    assert.equal(writing,false);
    await element('grants').children[0].children[2].children[2].onclick();
    assert.equal(revoked,true);
    assert.deepEqual(updates,[true,false]);
    const stale=toggle();
    ui.reset();
    await stale.onclick();
    assert.deepEqual(updates,[true,false]);
    assert.equal(element('grants').children.length,0);
  } finally { delete global.document; delete global.confirm; }
});

function mockSharing(initial) {
  const state = {current:initial, menu:[], writes:[],reads:0};
  const options = {
    client:'target',
    approve:async()=>{state.current ??= false;},
    rpc:async(name,params)=>{
      if (name==='menu_edit_access') {
        state.menu.push({...params});
        return {data:[{client:'target',consent:state.menuConsent || 'this-grant',enabled:true}]};
      }
      if (name!=='measurement_sharing' || state.fail) return {error:{}};
      if ('p_allow' in params) {
        state.writes.push({...params});
        if (state.failWrite) return {error:{}};
        state.current=params.p_allow;
      } else state.reads++;
      const data = [{client:'unrelated',consent:'other',enabled:true}];
      if (state.current!==undefined) data.push({client:'target',consent:state.consent || 'this-grant',enabled:state.current});
      return {data};
    }
  };
  return {state,options};
}

test('new connections default on, support opting out of measurements, and require an explicit approval',async()=>{
  for (const decision of ['both','workouts','deny']) {
    const {state,options}=mockSharing();
    const page=await consentPage(options);
    const box=page.el('shareMeasurements');
    assert.equal(box.checked,true);
    assert.match(page.el('allow').textContent,/体組成も含めて/);
    assert.deepEqual(state.writes,[]);
    if (decision==='workouts') {
      box.checked=false;box.onchange();
      assert.match(page.el('allow').textContent,/記録とメニュー/);
    }
    await page.el(decision==='deny'?'deny':'allow').onclick();
    assert.equal(page.redirect,callback+(decision==='deny'?'?error=access_denied':'?code=example'));
    assert.deepEqual(state.menu,decision==='deny'?[]:[{p_consent:'this-grant',p_allow:true}]);
    assert.deepEqual(state.writes,decision==='both'?[{p_consent:'this-grant',p_allow:true}]:[]);
  }
});

test('existing choices, automatic redirects and concurrent opt-outs remain intact',async()=>{
  for (const initial of [true,false]) {
    const {state,options}=mockSharing(initial);
    const page=await consentPage(options);
    assert.equal(page.el('shareMeasurements').checked,initial);
    await page.el('allow').onclick();
    assert.equal(page.redirect,callback+'?code=example');
    assert.deepEqual(state.writes,[]);
    const reads=state.reads;
    const automatic=await consentPage({...options,automatic:true});
    assert.equal(automatic.redirect,callback+'?code=example');
    assert.equal(state.reads,reads);
    assert.equal(state.menu.length,1);
  }
  const {state,options}=mockSharing(true);
  const page=await consentPage(options);
  state.current=false;
  await page.el('allow').onclick();
  assert.equal(page.approvals,0);
  assert.equal(page.el('shareMeasurements').checked,false);
  assert.deepEqual(state.writes,[]);
});

test('sharing requires a valid approval and matching client, and recovery never repeats OAuth',async()=>{
  for(const redirect of [callback+'?error=access_denied',callback+'?state=only','https://chatgpt.com/connector/oauth/other?code=test']) {
    const {state,options}=mockSharing();
    const page=await consentPage({...options,redirect});
    await page.el('allow').onclick();
    assert.deepEqual(state.writes,[]);
  }
  const {state,options}=mockSharing();
  state.fail=true;
  const page=await consentPage(options);
  assert.equal(page.el('permission').hidden,true);
  assert.equal(page.el('retrySharing').hidden,false);
  state.fail=false;
  await page.el('retrySharing').onclick();
  state.failWrite=true;
  await page.el('allow').onclick();
  assert.equal(page.redirect,undefined);
  assert.equal(page.el('retrySharing').hidden,false);
  state.failWrite=false;
  await page.el('retrySharing').onclick();
  assert.equal(page.approvals,1);
  assert.equal(page.redirect,callback+'?code=example');
  assert.equal(state.current,true);
  const replaced=mockSharing();
  replaced.state.failWrite=true;
  const retry=await consentPage(replaced.options);
  await retry.el('allow').onclick();
  replaced.state.consent='different-grant';
  replaced.state.failWrite=false;
  await retry.el('retrySharing').onclick();
  assert.equal(replaced.state.current,false);
  assert.equal(retry.redirect,undefined);
  assert.equal(replaced.state.writes.length,1);
  const missing=mockSharing();
  const noMatch=await consentPage({...missing.options,approve:undefined});
  await noMatch.el('allow').onclick();
  assert.equal(noMatch.redirect,undefined);
  assert.deepEqual(missing.state.writes,[]);
});

test('a different menu consent cannot complete the connection',async()=>{
  const {state,options}=mockSharing();
  state.menuConsent='wrong';
  const page=await consentPage(options);
  await page.el('allow').onclick();
  assert.equal(page.redirect,undefined);
  assert.equal(page.el('retrySharing').hidden,false);
  state.menuConsent=null;
  await page.el('retrySharing').onclick();
  assert.equal(page.approvals,1);
  assert.equal(page.redirect,callback+'?code=example');
});

test('Fitbit sharing is scoped to one ChatGPT connection and removed after logout',async()=>{
  const review=require('../review.js');
  class Node {
    children=[];
    append(...nodes){this.children.push(...nodes);}
    set textContent(value){this.value=value;this.children=[];}
    get textContent(){return this.value;}
  }
  const nodes={},element=id=>nodes[id]??=new Node();
  const grants=['one','two'].map(client=>({client,consent:'grant-'+client,enabled:false}));
  const oauth=()=>({listGrants:async()=>({data:grants.map(({client:id})=>({client:{id,name:id}}))})});
  let allowed=false,changes=0;
  const fitbitRequest=async(user,params)=>{
    assert.equal(user,'alice');
    if(params.action==='status') return {connected:true,sleep:true,vitals:true,grants};
    assert.equal(params.action,'share');
    assert.equal(params.consent,'grant-two');
    grants[1].enabled=params.enabled;
    changes++;
    return {ok:true};
  };
  global.document={createElement:()=>new Node()};
  global.confirm=()=>allowed;
  try {
    const ui=review.create({element,config:{url:'https://example.test'},owner:()=>'alice',oauth,
      request:async()=>grants.map(g=>({...g,enabled:false})),fitbitRequest});
    await ui.refresh();
    assert.equal(element('chatSummary').textContent,'2件の接続');
    element('connections').open=true;
    await element('connections').ontoggle();
    const section=()=>element('grants').children[1];
    const toggle=()=>section().children[2].children.find(n=>n.textContent.startsWith('Fitbit'));
    assert.ok(!section().open);
    await toggle().onclick();
    assert.equal(changes,0);
    allowed=true;
    await toggle().onclick();
    assert.equal(changes,1);
    assert.equal(section().open,true);
    assert.equal(grants[0].enabled,false);
    assert.match(toggle().textContent,/停止/);
    await toggle().onclick();
    assert.equal(grants[1].enabled,false);
    const stale=toggle();
    ui.reset();
    await stale.onclick();
    assert.equal(changes,2);
    assert.equal(element('grants').children.length,0);
  } finally {delete global.document;delete global.confirm;}
});
