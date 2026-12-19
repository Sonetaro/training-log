begin;

-- A grant applies only to this exact OAuth authorization. No grant on signup.
create table training_private.import_grants (
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null, consent_id uuid not null, consent_time timestamptz not null,
  primary key (user_id, client_id)
);
create table training_private.workout_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null, client_id uuid not null,
  created_at timestamptz not null default now(),
  sets jsonb not null,
  foreign key(user_id,client_id) references training_private.import_grants on delete cascade
);
create index workout_drafts_owner on training_private.workout_drafts(user_id,client_id);
alter table training_private.import_grants enable row level security;
alter table training_private.workout_drafts enable row level security;
revoke all on training_private.import_grants, training_private.workout_drafts from public, anon, authenticated;
create policy no_direct_access on training_private.import_grants for all using (false) with check (false);
create policy no_direct_access on training_private.workout_drafts for all using (false) with check (false);

-- Private access to auth tables only. Never write to training_items as definer.
create function training_private.workout_draft(p_action text, p_id uuid, p_sets jsonb, p_allow boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  client uuid := (auth.jwt()->>'client_id')::uuid;
  consent auth.oauth_consents%rowtype;
  draft training_private.workout_drafts%rowtype;
  result jsonb;
  fields text[] := array['date','session','exercise','set','load_type','kg','reps','time','review'];
begin
  if owner_id is null or p_action is null or (client is not null) <> (p_action = 'send')
    or not exists (select 1 from auth.sessions s where s.id = (auth.jwt()->>'session_id')::uuid
      and s.user_id = owner_id and s.oauth_client_id is not distinct from client
      and (s.not_after is null or s.not_after > now()))
  then raise exception 'Session required' using errcode='42501'; end if;

  perform pg_advisory_xact_lock(hashtextextended('drafts:' || owner_id::text,0));
  -- Expire obsolete approvals and their pending batches, even on a reconnect.
  delete from training_private.import_grants g where g.user_id=owner_id and not exists (
    select 1 from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
    where c.user_id=g.user_id and c.client_id=g.client_id and c.id=g.consent_id
      and c.granted_at=g.consent_time and c.revoked_at is null and a.deleted_at is null);
  delete from training_private.workout_drafts d where d.user_id=owner_id
    and d.created_at <= now() - interval '7 days';

  if p_action='access' then
    if (p_id is null) <> (p_allow is null) then raise exception 'Invalid grant'; end if;
    if p_id is not null then
      select c.* into consent from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
        where c.id=p_id and c.user_id=owner_id and c.revoked_at is null and a.deleted_at is null;
      if not found then raise exception 'Consent required' using errcode='42501'; end if;
      if p_allow then
        insert into training_private.import_grants values(owner_id,consent.client_id,consent.id,consent.granted_at)
          on conflict do nothing;
      else
        delete from training_private.import_grants g where g.user_id=owner_id and g.client_id=consent.client_id;
      end if;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('client',c.client_id,'consent',c.id,'enabled',g.consent_id is not null)),
      '[]'::jsonb) into result from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
      left join training_private.import_grants g on g.user_id=c.user_id and g.client_id=c.client_id
        and g.consent_id=c.id and g.consent_time=c.granted_at
      where c.user_id=owner_id and c.revoked_at is null and a.deleted_at is null;
    return result;
  elsif p_action='send' then
    if not exists (select 1 from training_private.import_grants g where g.user_id=owner_id and g.client_id=client)
      then raise exception 'Import consent required' using errcode='42501'; end if;
    -- Only the nine editable text fields. Never accept include flags, IDs or account fields.
    if jsonb_typeof(p_sets) is distinct from 'array' or octet_length(p_sets::text)>120000
      or jsonb_array_length(p_sets) not between 1 and 100 or exists (
        select 1 from jsonb_array_elements(p_sets) r where jsonb_typeof(r)<>'object'
          or not (r ?& fields) or (r - fields)<>'{}'::jsonb
          or exists (select 1 from jsonb_each(r) f where jsonb_typeof(f.value)<>'string'
            or length(r->>f.key)>case f.key when 'review' then 160 when 'exercise' then 80 else 16 end
            or (r->>f.key) ~ '[[:cntrl:]]'))
      then raise exception 'Invalid draft' using errcode='22023'; end if;
    select * into draft from training_private.workout_drafts d
      where d.user_id=owner_id and d.client_id=client and d.sets=p_sets limit 1;
    if not found then
      if (select count(*) from training_private.workout_drafts d where d.user_id=owner_id)>=10 then
        return jsonb_build_object('status','full');
      end if;
      insert into training_private.workout_drafts(user_id,client_id,sets)
        values(owner_id,client,p_sets) returning * into draft;
    end if;
    return jsonb_build_object('status','pending','expires_at',draft.created_at + interval '7 days');
  elsif p_action='list' then
    select coalesce(jsonb_agg(jsonb_build_object('id',d.id,'client',d.client_id,
      'expires_at',d.created_at + interval '7 days','count',jsonb_array_length(d.sets),
      'first_day',(select min(nullif(s->>'date','')) from jsonb_array_elements(d.sets) s),
      'last_day',(select max(nullif(s->>'date','')) from jsonb_array_elements(d.sets) s))
      order by d.created_at desc),'[]'::jsonb) into result
      from training_private.workout_drafts d where d.user_id=owner_id;
    return result;
  elsif p_action in ('open','discard') then
    select * into draft from training_private.workout_drafts d where d.user_id=owner_id and d.id=p_id for update;
    if not found then return jsonb_build_object('unavailable',true); end if;
    if p_action='open' then return jsonb_build_object('sets',draft.sets); end if;
    delete from training_private.workout_drafts d where d.user_id=owner_id and d.id=p_id;
    return jsonb_build_object('discarded',true);
  end if;
  raise exception 'Invalid action' using errcode='22023';
end;
$$;

create function public.import_draft_access(p_consent uuid default null,p_allow boolean default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.workout_draft('access',p_consent,null,p_allow);
$$;
create function public.workout_draft(p_action text,p_id uuid default null,p_sets jsonb default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.workout_draft(p_action,p_id,p_sets,null);
$$;

-- The interactive session confirms reviewed records. Check, import and consume in one transaction.
create function public.accept_workout_draft(p_batch uuid,p_records jsonb,p_seen jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  result jsonb;
begin
  if training_private.workout_draft('open',p_batch,null,null) ? 'unavailable' then
    return jsonb_build_object('unavailable',true);
  end if;
  result := public.import_workouts('add',p_batch,p_records,p_seen);
  if result ? 'added' or result ? 'alreadyProcessed' then
    perform training_private.workout_draft('discard',p_batch,null,null);
  end if;
  return result;
end;
$$;
revoke all on function training_private.workout_draft(text,uuid,jsonb,boolean),
  public.import_draft_access(uuid,boolean),public.workout_draft(text,uuid,jsonb),
  public.accept_workout_draft(uuid,jsonb,jsonb) from public,anon;
grant execute on function training_private.workout_draft(text,uuid,jsonb,boolean),
  public.import_draft_access(uuid,boolean),public.workout_draft(text,uuid,jsonb),
  public.accept_workout_draft(uuid,jsonb,jsonb) to authenticated;
commit;
