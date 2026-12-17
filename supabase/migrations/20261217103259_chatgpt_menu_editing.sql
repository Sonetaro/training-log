begin;

-- One opt-in per user and OAuth client. A new consent does not inherit access.
create table training_private.menu_grants (
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null,
  consent_id uuid not null,
  consent_time timestamptz not null,
  proposal_id uuid,
  proposal_session uuid,
  expires_at timestamptz,
  base_revision bigint,
  proposed jsonb,
  primary key (user_id,client_id)
);
alter table training_private.menu_grants enable row level security;
revoke all on training_private.menu_grants from public, anon, authenticated;
create policy no_direct_access on training_private.menu_grants for all using (false) with check (false);

create function training_private.menu_edit_access(p_consent uuid, p_allow boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  claims jsonb := auth.jwt();
  consent auth.oauth_consents%rowtype;
  result jsonb;
begin
  if owner_id is null or claims ->> 'client_id' is not null or not exists (
    select 1 from auth.sessions s where s.id = (claims ->> 'session_id')::uuid
      and s.user_id = owner_id and s.oauth_client_id is null
      and (s.not_after is null or s.not_after > now())
  ) then raise exception 'Interactive session required' using errcode = '42501'; end if;
  if (p_consent is null) <> (p_allow is null) then
    raise exception 'Invalid access settings' using errcode = '22023';
  end if;
  if p_consent is not null then
    select c.* into consent from auth.oauth_consents c
      where c.id = p_consent and c.user_id = owner_id and c.revoked_at is null;
    if not found then raise exception 'Consent required' using errcode = '42501'; end if;
    delete from training_private.menu_grants g
      where g.user_id = owner_id and g.client_id = consent.client_id;
    if p_allow then
      insert into training_private.menu_grants(user_id,client_id,consent_id,consent_time)
        values(owner_id,consent.client_id,consent.id,consent.granted_at);
    end if;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'client',c.client_id,'consent',c.id,'enabled',g.consent_id is not null
  )), '[]'::jsonb) into result
    from auth.oauth_consents c left join training_private.menu_grants g
      on g.user_id = c.user_id and g.client_id = c.client_id
      and g.consent_id = c.id and g.consent_time = c.granted_at
    where c.user_id = owner_id and c.revoked_at is null;
  return result;
end;
$$;

-- The legacy sync validator accepts extra tuple fields. Reject them and
-- enforce the browser's assistance and label constraints for external writes.
create function training_private.valid_chat_menu(plan jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  menu jsonb;
  exercise jsonb;
  label text;
  labels text[] := '{}';
  names text[];
begin
  if plan is null or not (plan ? 'rotation') or not training_private.training_valid_payload('menus',plan)
    then return false; end if;
  for menu in select value from jsonb_each(plan - 'rotation') loop
    label := menu ->> 'label';
    if (menu - 'label' - 'exercises') <> '{}'::jsonb or label = any(labels)
      or label ~ '[[:cntrl:]]|^[[:space:]　]|[[:space:]　]$'
      or length(label) + length(regexp_replace(label, U&'[\0001-\FFFF]', '', 'g')) > 80 then return false; end if;
    labels := array_append(labels,label);
    names := '{}';
    for exercise in select value from jsonb_array_elements(menu -> 'exercises') loop
      label := exercise ->> 0;
      if label = any(names) or label ~ '[[:cntrl:]]|^[[:space:]　]|[[:space:]　]$'
        or length(label) + length(regexp_replace(label, U&'[\0001-\FFFF]', '', 'g')) > 80
        or jsonb_array_length(exercise) not in (3,4) then return false; end if;
      names := array_append(names,label);
      if jsonb_array_length(exercise) = 4 and (
        exercise -> 2 <> 'true'::jsonb or jsonb_typeof(exercise -> 3) <> 'number'
        or (exercise ->> 3)::numeric <= 0 or (exercise ->> 3)::numeric >= 1000
        or (exercise ->> 3)::float8 not between 0 and 999.9999999999999
      ) then return false; end if;
    end loop;
  end loop;
  return true;
exception when others then return false;
end;
$$;
revoke all on function training_private.valid_chat_menu(jsonb) from public, anon, authenticated;

create function training_private.chat_menu(p_action text,p_revision bigint,p_menu jsonb,p_proposal uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  claims jsonb := auth.jwt();
  sid uuid := (claims ->> 'session_id')::uuid;
  access_row training_private.menu_grants%rowtype;
  current_menu jsonb;
  rev bigint;
  token uuid;
  result jsonb;
begin
  select g.* into access_row from training_private.menu_grants g
    join auth.oauth_consents c on c.id=g.consent_id and c.user_id=g.user_id and c.client_id=g.client_id
      and c.granted_at=g.consent_time and c.revoked_at is null
    join auth.oauth_clients a on a.id=g.client_id and a.deleted_at is null
    join auth.sessions s on s.user_id=g.user_id and s.oauth_client_id=g.client_id
    where g.user_id=owner_id and g.client_id=(claims ->> 'client_id')::uuid and s.id=sid
      and (s.not_after is null or s.not_after > now())
    for update of g;
  if not found then raise exception 'Menu access required' using errcode='42501'; end if;

  select t.revision, case when not t.deleted then t.payload end into rev,current_menu
    from public.training_items t where t.user_id=owner_id and t.item_key='menus';
  rev := coalesce(rev,0);
  if p_action = 'read' then return jsonb_build_object('revision',rev,'menu',current_menu); end if;

  if p_action = 'preview' then
    if p_revision is distinct from rev then return '{"status":"stale"}'::jsonb; end if;
    if not training_private.valid_chat_menu(p_menu) then
      raise exception 'Invalid menu' using errcode='22023';
    end if;
    token := gen_random_uuid();
    update training_private.menu_grants set proposal_id=token, proposal_session=sid,
      expires_at=now()+interval '15 minutes', base_revision=rev, proposed=p_menu
      where user_id=owner_id and client_id=access_row.client_id;
    return jsonb_build_object('status','preview','proposal_id',token,'revision',rev,'menu',current_menu);
  end if;

  if p_action is distinct from 'apply' or p_proposal is null or p_menu is not null or p_revision is not null
    or access_row.proposal_id is distinct from p_proposal or access_row.proposal_session is distinct from sid
    or access_row.expires_at <= now() or access_row.proposed is null then
    return '{"status":"expired"}'::jsonb;
  end if;
  update training_private.menu_grants set proposal_id=null,proposal_session=null,expires_at=null,
    base_revision=null,proposed=null where user_id=owner_id and client_id=access_row.client_id;
  if rev is distinct from access_row.base_revision then return '{"status":"stale"}'::jsonb; end if;
  -- Fixed key and owner, compare-and-swap even if the app saves after the SELECT.
  result := training_private.save_interactive_item('menus',access_row.proposed,rev);
  if not (result ->> 'ok')::boolean then return '{"status":"stale"}'::jsonb; end if;
  return jsonb_build_object('status','applied','revision',rev+1);
end;
$$;

create function public.menu_edit_access(p_consent uuid default null,p_allow boolean default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.menu_edit_access(p_consent,p_allow);
$$;
create function public.chat_menu(p_action text,p_revision bigint default null,p_menu jsonb default null,p_proposal uuid default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.chat_menu(p_action,p_revision,p_menu,p_proposal);
$$;
revoke all on function training_private.menu_edit_access(uuid,boolean),public.menu_edit_access(uuid,boolean),
  training_private.chat_menu(text,bigint,jsonb,uuid),public.chat_menu(text,bigint,jsonb,uuid) from public,anon;
grant execute on function training_private.menu_edit_access(uuid,boolean),public.menu_edit_access(uuid,boolean),
  training_private.chat_menu(text,bigint,jsonb,uuid),public.chat_menu(text,bigint,jsonb,uuid) to authenticated;
commit;
