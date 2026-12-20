begin;

-- Keep the legacy reader/accept path until pending batches expire. Even older
-- clients must not grant draft access or submit new drafts.
alter function training_private.workout_draft(text,uuid,jsonb,boolean) rename to legacy_workout_draft;
revoke all on function training_private.legacy_workout_draft(text,uuid,jsonb,boolean) from public,anon,authenticated;
create function training_private.workout_draft(p_action text,p_id uuid,p_sets jsonb,p_allow boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if p_action='send' or p_allow is true then
    raise exception 'Draft submission retired' using errcode='42501';
  end if;
  return training_private.legacy_workout_draft(p_action,p_id,p_sets,p_allow);
end;
$$;

-- Serialize interactive record saves with CSV and direct imports for this user.
create or replace function training_private.save_training_item(p_item_key text,p_payload jsonb,p_base_revision bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if auth.jwt()->>'client_id' is not null then
    raise exception 'Read only' using errcode='42501';
  end if;
  if p_item_key like 'record:%' then
    perform pg_advisory_xact_lock(hashtextextended('workout-import:'||auth.uid()::text,0));
  end if;
  return training_private.save_interactive_item(p_item_key,p_payload,p_base_revision);
end;
$$;

-- Independent opt-in, never copied from import_grants.
create table training_private.workout_write_grants (
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null, consent_id uuid not null, consent_time timestamptz not null,
  primary key(user_id,client_id)
);
-- Only the fingerprint of the preview is retained, never a pending workout.
create table training_private.workout_checks (
  user_id uuid not null, client_id uuid not null, session_id uuid not null,
  ticket uuid not null unique default gen_random_uuid(), fingerprint bytea not null,
  expires_at timestamptz not null default now()+interval '15 minutes',
  primary key(user_id,client_id,session_id),
  foreign key(user_id,client_id) references training_private.workout_write_grants on delete cascade
);
alter table training_private.workout_write_grants enable row level security;
alter table training_private.workout_checks enable row level security;
revoke all on training_private.workout_write_grants, training_private.workout_checks from public,anon,authenticated;
create policy no_direct_access on training_private.workout_write_grants for all using(false) with check(false);
create policy no_direct_access on training_private.workout_checks for all using(false) with check(false);

create function training_private.workout_write(p_action text,p_id uuid,p_allow boolean,p_sets jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  owner_id uuid := auth.uid();
  client uuid := (auth.jwt()->>'client_id')::uuid;
  sid uuid := (auth.jwt()->>'session_id')::uuid;
  consent auth.oauth_consents%rowtype;
  result jsonb;
  snapshot jsonb;
  accepted jsonb;
  excluded jsonb;
  signature bytea;
  token uuid;
  expiry timestamptz;
  group_row record;
  record_id text;
  mode_id text;
  n integer := 0;
begin
  if owner_id is null or p_action is null or (client is null) <> (p_action='access')
    or not exists(select 1 from auth.sessions s where s.id=sid and s.user_id=owner_id
      and s.oauth_client_id is not distinct from client and (s.not_after is null or s.not_after>now()))
    then raise exception 'Session required' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('workout-import:'||owner_id::text,0));
  delete from training_private.workout_write_grants g where g.user_id=owner_id and not exists (
    select 1 from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
    where c.id=g.consent_id and c.granted_at=g.consent_time and c.user_id=g.user_id
      and c.client_id=g.client_id and c.revoked_at is null and a.deleted_at is null);
  delete from training_private.workout_checks k where k.user_id=owner_id and k.expires_at<=now();
  if p_action='access' then
    if (p_id is null) <> (p_allow is null) then raise exception 'Invalid grant'; end if;
    if p_id is not null then
      select c.* into consent from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
        where c.id=p_id and c.user_id=owner_id and c.revoked_at is null and a.deleted_at is null;
      if not found then raise exception 'Consent required' using errcode='42501'; end if;
      if p_allow then
        insert into training_private.workout_write_grants values(owner_id,consent.client_id,consent.id,consent.granted_at)
          on conflict do nothing;
      else
        delete from training_private.workout_write_grants g where g.user_id=owner_id and g.client_id=consent.client_id;
      end if;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('client',c.client_id,'consent',c.id,'enabled',g.consent_id is not null)),
      '[]'::jsonb) into result from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
      left join training_private.workout_write_grants g on g.user_id=c.user_id and g.client_id=c.client_id
        and g.consent_id=c.id and g.consent_time=c.granted_at
      where c.user_id=owner_id and c.revoked_at is null and a.deleted_at is null;
    return result;
  end if;

  if not exists(select 1 from training_private.workout_write_grants g where g.user_id=owner_id and g.client_id=client)
    then raise exception 'Write consent required' using errcode='42501'; end if;
  if not ((p_action='preview' and p_id is null and p_allow is null)
    or (p_action='add' and p_id is not null and p_allow is true)) then
    raise exception 'Confirmation required' using errcode='42501';
  end if;

  if jsonb_typeof(p_sets) is distinct from 'array' or octet_length(p_sets::text)>120000
    or jsonb_array_length(p_sets) not between 1 and 100 then raise exception 'Invalid sets' using errcode='22023'; end if;
  if exists(
    select 1 from jsonb_array_elements(p_sets) r where jsonb_typeof(r)<>'object'
      or not (r ?& array['date','session','exercise','set','load_type','reps'])
      or (r - array['date','session','exercise','set','load_type','kg','reps','time'])<>'{}'::jsonb
      or r<>jsonb_strip_nulls(r)
      or r->>'date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or (r->>'date')::date::text<>r->>'date'
      or (r->>'date')::date > (now() at time zone 'Asia/Tokyo')::date
      or jsonb_typeof(r->'exercise')<>'string' or length(btrim(r->>'exercise')) not between 1 and 80
      or r->>'exercise'<>btrim(r->>'exercise') or r->>'exercise' ~ '[[:cntrl:]]'
      or jsonb_typeof(r->'session')<>'number' or r->>'session' !~ '^[1-9][0-9]{0,2}$'
      or jsonb_typeof(r->'set')<>'number' or r->>'set' !~ '^[1-9][0-9]?$|^100$'
      or jsonb_typeof(r->'reps')<>'number' or r->>'reps' !~ '^[1-9][0-9]{0,4}$'
      or r->>'load_type' not in ('bodyweight','assisted','added','weight')
      or case when r->>'load_type'='bodyweight' then r ? 'kg' and r->'kg'<>'0'::jsonb
         else jsonb_typeof(r->'kg') is distinct from 'number' or r->>'kg' !~ '^[0-9]{1,5}(\.[0-9]{1,5})?$'
           or (r->>'kg')::numeric<=0 end
      or (r ? 'time' and r->>'time' !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
  ) or exists(
    select 1 from jsonb_array_elements(p_sets) r group by r->>'date',r->>'session',lower(r->>'exercise')
    having count(*)<>count(distinct r->>'set') or count(*)<>max((r->>'set')::int)
      or count(distinct r->>'exercise')<>1 or count(distinct (r->>'load_type'='weight'))<>1
  ) then raise exception 'Invalid workout' using errcode='22023'; end if;

  -- Freeze revisions and exclude a whole exercise when it is already recorded
  -- that day. Identical sets with different set numbers in a new group are valid.
  with history as (
    select t.item_key,t.revision,t.payload from public.training_items t
    where t.user_id=owner_id and not t.deleted and t.item_key like 'record:%'
      and t.payload->>'date' in (select r->>'date' from jsonb_array_elements(p_sets) r)
  ), classified as (
    select r,ord,exists(select 1 from history h cross join lateral jsonb_array_elements(h.payload->'exercises') e
      where h.payload->>'date'=r->>'date' and lower(btrim(e->>'name'))=lower(r->>'exercise')
        and exists(select 1 from jsonb_array_elements(e->'sets') s where coalesce(s->>'r','')<>'' or coalesce(s->>'w','')<>'')
    ) as duplicate from jsonb_array_elements(p_sets) with ordinality x(r,ord)
  )
  select (select jsonb_object_agg(item_key,revision) from history),
    coalesce(jsonb_agg(r order by ord) filter(where not duplicate),'[]'::jsonb),
    coalesce(jsonb_agg(r order by ord) filter(where duplicate),'[]'::jsonb)
    into snapshot,accepted,excluded from classified;
  signature:=sha256(convert_to(jsonb_build_array(p_sets,snapshot,accepted)::text,'UTF8'));
  if p_action='preview' then
    delete from training_private.workout_checks k where k.user_id=owner_id and k.client_id=client and k.session_id=sid;
    if accepted<>'[]'::jsonb then
      insert into training_private.workout_checks(user_id,client_id,session_id,fingerprint)
        values(owner_id,client,sid,signature) returning ticket,expires_at into token,expiry;
    end if;
    return jsonb_build_object('sets',accepted,'excluded',excluded,'ticket',token,'expires_at',expiry);
  end if;

  delete from training_private.workout_checks k where k.user_id=owner_id and k.client_id=client
    and k.session_id=sid and k.ticket=p_id and k.expires_at>now() and k.fingerprint=signature;
  if not found then return jsonb_build_object('changed',true); end if;
  for group_row in
    with exercises as (
      select r->>'date' as day,(r->>'session')::int as seq,r->>'exercise' as name,
        bool_and(r->>'load_type'<>'weight') as bw,min(ord) as position,
        jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'w',case r->>'load_type' when 'bodyweight' then '' when 'assisted' then '-'||(r->>'kg') else r->>'kg' end,
          'r',r->>'reps','recordedAt',case when r ? 'time' then (r->>'date')||'T'||(r->>'time')||':00+09:00' end
        )) order by (r->>'set')::int) as sets
      from jsonb_array_elements(accepted) with ordinality x(r,ord) group by 1,2,3
    )
    select day,seq,jsonb_agg(jsonb_build_object('name',name,'bodyweight',bw,'sets',sets) order by position) as exercises
    from exercises group by day,seq order by day,seq
  loop
    n:=n+1;
    record_id:='csv:'||p_id::text||':'||n::text;
    mode_id:='M'||replace(gen_random_uuid()::text,'-','');
    -- Only fresh keys at revision zero. Reuse the app's existing payload validator.
    result:=training_private.save_interactive_item('record:'||record_id,jsonb_build_object(
      'id',record_id,'date',group_row.day,'mode',mode_id,'rotation',jsonb_build_array(mode_id),
      'menuLabel','ChatGPT '||group_row.seq,'exercises',group_row.exercises),0);
    if (result->>'ok')::boolean is not true then raise exception 'Import collision'; end if;
  end loop;
  return jsonb_build_object('added',n,'sets',jsonb_array_length(accepted),'excluded',jsonb_array_length(excluded));
end;
$$;

create function public.workout_write_access(p_consent uuid default null,p_allow boolean default null)
returns jsonb language sql security invoker set search_path='' as $$
  select training_private.workout_write('access',p_consent,p_allow,null);
$$;
create function public.preview_workouts(p_sets jsonb)
returns jsonb language sql security invoker set search_path='' as $$
  select training_private.workout_write('preview',null,null,p_sets);
$$;
create function public.add_workouts(p_ticket uuid,p_confirmed boolean,p_sets jsonb)
returns jsonb language sql security invoker set search_path='' as $$
  select training_private.workout_write('add',p_ticket,p_confirmed,p_sets);
$$;
revoke all on function training_private.workout_draft(text,uuid,jsonb,boolean),
  training_private.workout_write(text,uuid,boolean,jsonb),public.workout_write_access(uuid,boolean),
  public.preview_workouts(jsonb),public.add_workouts(uuid,boolean,jsonb) from public,anon;
grant execute on function training_private.workout_draft(text,uuid,jsonb,boolean),
  training_private.workout_write(text,uuid,boolean,jsonb),public.workout_write_access(uuid,boolean),
  public.preview_workouts(jsonb),public.add_workouts(uuid,boolean,jsonb) to authenticated;
commit;
