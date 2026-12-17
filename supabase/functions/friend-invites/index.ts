import { createClient } from 'npm:@supabase/supabase-js@2.120.0'

const headers = {
  'Access-Control-Allow-Origin': 'https://sonetaro.github.io',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Cache-Control': 'no-store',
}
const reply = (body: object, status = 200) => Response.json(body, { status, headers })
const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
})

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (req.method !== 'POST') return reply({ error: 'invalid' }, 405)
  const token = req.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  if (!token) return reply({ error: 'unauthorized' }, 401)
  try {
    const { data, error } = await admin.auth.getClaims(token)
    const claims = data?.claims
    if (error || !claims?.sub || !claims.session_id || claims.role !== 'authenticated' || claims.client_id) {
      return reply({ error: 'unauthorized' }, 401)
    }
    const body = await req.json().catch(() => null)
    const action = body?.action
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : ''
    if (!['status', 'invite', 'grant', 'revoke'].includes(action) ||
        (action !== 'status' && (email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)))) {
      return reply({ error: 'invalid' }, 400)
    }
    const result = await admin.rpc('invitation_action', {
      p_user: claims.sub, p_session: claims.session_id, p_action: action, p_email: email,
    })
    if (result.error || !result.data) return reply({ error: 'unavailable' }, 503)
    if (result.data.error === 'unauthorized') return reply({ error: 'unauthorized' }, 401)
    if (result.data.error === 'forbidden') return reply({ error: 'forbidden' }, 403)
    if (action !== 'invite' || result.data.status !== 'reserved') return reply(result.data)

    const sent = await admin.auth.admin.inviteUserByEmail(email)
    if (sent.error) {
      if (sent.error.status === 429) return reply({ error: 'limited' }, 429)
      if (sent.error.code === 'email_exists') return reply({ status: 'registered' })
      return reply({ error: 'send_failed' }, 502)
    }
    return reply({ status: 'sent' })
  } catch {
    return reply({ error: 'unavailable' }, 503)
  }
})
