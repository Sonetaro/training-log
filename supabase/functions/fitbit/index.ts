import { createClient } from 'npm:@supabase/supabase-js@2.120.1'
import { readDays, validRange } from './health.ts'

const base = 'https://sonetaro.github.io/training-log/'
const redirect = base+'fitbit.html'
const sleepScope='https://www.googleapis.com/auth/googlehealth.sleep.readonly'
const vitalsScope='https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly'
const headers={
  'Access-Control-Allow-Origin': new URL(base).origin,
  'Access-Control-Allow-Methods':'POST, OPTIONS',
  'Access-Control-Allow-Headers':'authorization, apikey, content-type',
  'Cache-Control':'private, no-store',
}
const reply=(body:object,status=200)=>Response.json(body,{status,headers})
const fail=(error:string,status=400)=>reply({error},status)
const admin=createClient(Deno.env.get('SUPABASE_URL')!,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,{
  auth:{persistSession:false,autoRefreshToken:false},
})
// Route only by the verified Supabase subject. Never trust IDs in the request body.
function googleClient(sub:string) {
  const personal = Deno.env.get('FITBIT_PERSONAL_USER_ID')?.trim() === sub
  const prefix = personal ? 'FITBIT_PERSONAL_GOOGLE_' : 'FITBIT_GOOGLE_'
  const client_id = Deno.env.get(prefix+'CLIENT_ID')?.trim() ?? ''
  const client_secret = Deno.env.get(prefix+'CLIENT_SECRET')?.trim() ?? ''
  const ready = client_id.endsWith('.apps.googleusercontent.com') && !!client_secret
  return {client_id,ready,exchange}

  async function exchange(input:Record<string,string>) {
    const result=await fetch('https://oauth2.googleapis.com/token',{
      method:'POST',body:new URLSearchParams({client_id,client_secret,...input}),redirect:'error',signal:AbortSignal.timeout(8000),
    })
    const data=await result.json()
    if(!result.ok || !data.access_token) throw Error(data.error==='invalid_grant'?'reauthorize':'exchange')
    return data
  }
}

Deno.serve(async (req:Request)=>{
  if(req.method==='OPTIONS') return new Response(null,{status:204,headers})
  if(req.method!=='POST') return fail('invalid',405)
  const jwt=req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  if(!jwt) return fail('unauthorized',401)
  try {
    const {data,error}=await admin.auth.getClaims(jwt)
    const claims=data?.claims
    if(error || !claims?.sub || !claims.session_id || claims.role!=='authenticated') return fail('unauthorized',401)
    const {client_id,ready,exchange}=googleClient(claims.sub)
    const input=await req.json().catch(()=>null)
    const action=input?.action
    const chat=claims.client_id!=null
    if(!['status','authorize','connect','check','share','disconnect','read'].includes(action)) return fail('invalid')
    if(chat!==(action==='read')) return fail('forbidden',403)
    async function rpc(name:string,args:object={}) {
      const result=await admin.rpc('fitbit_action',{
        p_user:claims!.sub,p_session:claims!.session_id,p_client:claims!.client_id??null,p_action:name,p_args:args,
      })
      if(result.error || !result.data) throw Error('unavailable')
      if(result.data.error) throw Error(result.data.error)
      return result.data
    }
    if(action==='disconnect'){
      const {token}=await rpc('disconnect')
      let revoked=false
      try {
        if(token) revoked=(await fetch('https://oauth2.googleapis.com/revoke',{
          method:'POST',body:new URLSearchParams({token}),redirect:'error',signal:AbortSignal.timeout(5000),
        })).ok
      } catch { /* Local grants and the stored token have already been deleted. */ }
      return reply({revoked})
    }
    if(action==='share') {
      if(typeof input.enabled!=='boolean'||!(/^[a-f0-9-]{36}$/i.test(input.consent))) return fail('invalid')
      await rpc('share',{consent:input.consent,enabled:input.enabled})
      return reply({ok:true})
    }
    if(!chat) {
      const status=await rpc('status')
      if(action==='status') return reply({...status,ready})
      if(status.connected && action!=='check') return fail('connected')
    }
    if(!ready) return fail('setup',503)
    if(action==='authorize') {
      if(![input.challenge,input.state].every(v=>typeof v==='string' && /^[A-Za-z0-9_-]{43}$/.test(v))) return fail('invalid')
      const query=new URLSearchParams({client_id,redirect_uri:redirect,response_type:'code',prompt:'consent',
        access_type:'offline',scope:sleepScope+' '+vitalsScope,state:input.state,
        code_challenge:input.challenge,code_challenge_method:'S256'})
      return reply({url:'https://accounts.google.com/o/oauth2/v2/auth?'+query})
    }
    if(action==='connect'){
      if(typeof input.code!=='string'||!input.code||input.code.length>4096||typeof input.verifier!=='string'
        || !/^[A-Za-z0-9_-]{43}$/.test(input.verifier)) return fail('invalid')
      const data=await exchange({grant_type:'authorization_code',code:input.code,redirect_uri:redirect,code_verifier:input.verifier})
      const scopes=new Set(String(data.scope??'').split(' '))
      const sleep=scopes.has(sleepScope),vitals=scopes.has(vitalsScope)
      if(!sleep && !vitals) return fail('google_permission')
      if(!data.refresh_token) return fail('reauthorize')
      const until=data.refresh_token_expires_in?new Date(Date.now()+Number(data.refresh_token_expires_in)*1000).toISOString():null
      await rpc('connect',{token:data.refresh_token,until,sleep,vitals})
      return reply({ok:true,sleep,vitals})
    }
    const {from,to}=input
    if(!validRange(from,to)) return fail('invalid')
    const link=await rpc('read')
    const fresh=await exchange({grant_type:'refresh_token',refresh_token:link.token})
    const scopes=typeof fresh.scope==='string'?new Set(fresh.scope.split(' ')):null
    const sleep=link.sleep && (!scopes||scopes.has(sleepScope))
    const vitals=link.vitals && (!scopes||scopes.has(vitalsScope))
    if(!sleep && !vitals) return fail('google_permission')
    const days=await readDays(fresh.access_token,from,to,{sleep,vitals})
    await rpc('finish',{version:link.version,token:fresh.refresh_token??null})
    if(!chat) return reply({days:days.length, sleepDays:days.filter(d=>d.sleep_minutes!=null).length,
      heartDays:days.filter(d=>d.resting_bpm!=null).length,hrvDays:days.filter(d=>d.hrv_rmssd_ms!=null).length})
    return reply({from,to,sleep,vitals,days})
  } catch(err) {
    const code=err instanceof Error ? err.message : ''
    if(['forbidden','unauthorized','sharing'].includes(code)) return fail(code,403)
    if(['google_permission','reauthorize','exchange','connected','disconnected','invalid','limited','google_data'].includes(code)) return fail(code)
    return fail('unavailable',503)
  }
})
