const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const vm = require('node:vm');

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

async function setup(db) {
  const [app,client,other,grant,grant2,session,session2,bobSession,bobGrant,bobApp]=Array.from({length:10},()=>crypto.randomUUID());
  const alice = '11111111-1111-4111-8111-111111111111';
  const bob = '22222222-2222-4222-8222-222222222222';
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
  for(const row of [[app,alice,null],[bobApp,bob,null],[session,alice,client],[session2,alice,other],[bobSession,bob,client]])
    await db.query('insert into auth.sessions values($1,$2,$3,null)',row);
  await db.exec(read('supabase/migrations/20261211132907_restrict_oauth_to_workout_reads.sql'));
  await db.exec(read('supabase/migrations/20261217054926_csv_workout_import.sql'));
  await db.exec(read('supabase/migrations/20261217103259_chatgpt_menu_editing.sql'));
  await db.exec(read('supabase/migrations/20261217112435_linked_menu_access.sql'));
  await db.exec(read('supabase/migrations/20261219131108_workout_import_drafts.sql'));
  const login=async (user=alice,session_id=app,client_id=null)=>{
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false),set_config('app.claims',$2,false)",[user,JSON.stringify({client_id,session_id})]);
  };
  const oauth=()=>login(alice,session,client);
  const rpc=async (sql,params=[])=>(await db.query('select public.'+sql+' as result',params)).rows[0].result;
  return {app,client,other,grant,grant2,session,session2,bobSession,bobGrant,bobApp,alice,bob,login,oauth,rpc};
}
module.exports = {PGlite,toolsFor,setup};
