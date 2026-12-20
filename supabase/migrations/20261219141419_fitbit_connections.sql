begin;

-- Invite privileges are unrelated to Fitbit access. Only the existing owner is enrolled.
create table training_private.fitbit_access (
  user_id uuid primary key references auth.users(id) on delete cascade
);
insert into training_private.fitbit_access(user_id)
  select user_id from training_private.invite_roles where role='owner';

create table training_private.fitbit_links (
  user_id uuid primary key references training_private.fitbit_access on delete cascade,
  secret_id uuid not null unique,
  connected_at timestamptz not null default now(),
  checked_at timestamptz,
  valid_until timestamptz,
  sleep boolean not null, vitals boolean not null,
  check (sleep or vitals)
);
create table training_private.fitbit_grants (
  user_id uuid not null references training_private.fitbit_links on delete cascade,
  client_id uuid not null, consent_id uuid not null, consent_time timestamptz not null,
  primary key(user_id,client_id)
);
alter table training_private.fitbit_access enable row level security;
alter table training_private.fitbit_links enable row level security;
alter table training_private.fitbit_grants enable row level security;
revoke all on training_private.fitbit_access,training_private.fitbit_links,training_private.fitbit_grants
 from public,anon,authenticated,service_role;
create policy no_direct_access on training_private.fitbit_access for all using(false) with check(false);
create policy no_direct_access on training_private.fitbit_links for all using(false) with check(false);
create policy no_direct_access on training_private.fitbit_grants for all using(false) with check(false);

-- Clean up even when the app account or pilot membership is deleted.
create function training_private.drop_fitbit_secret()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  delete from vault.secrets where id=old.secret_id;
  return old;
end;
$$;
revoke all on function training_private.drop_fitbit_secret() from public,anon,authenticated;
create trigger fitbit_cleanup after delete on training_private.fitbit_links
  for each row execute function training_private.drop_fitbit_secret();

create function training_private.fitbit_available()
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from training_private.fitbit_access where user_id=auth.uid());
$$;
create function public.fitbit_available()
returns boolean language sql stable security invoker set search_path='' as $$
  select training_private.fitbit_available();
$$;
revoke all on function training_private.fitbit_available(),public.fitbit_available() from public,anon;
grant execute on function training_private.fitbit_available(),public.fitbit_available() to authenticated;

-- Called only by the Edge Function with identities from its verified Supabase token.
create function training_private.fitbit_action(p_user uuid,p_session uuid,p_client uuid,p_action text,p_args jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  link training_private.fitbit_links%rowtype;
  choices jsonb;
  sid uuid;
  token text;
  consent auth.oauth_consents%rowtype;
begin
  if not exists(select 1 from auth.sessions s join auth.users u on u.id=s.user_id
    where s.id=p_session and s.user_id=p_user and s.oauth_client_id is not distinct from p_client
      and (s.not_after is null or s.not_after>now()) and u.email_confirmed_at is not null
      and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now()))
    then return '{"error":"unauthorized"}'; end if;

  perform 1 from training_private.fitbit_access where user_id=p_user for update;
  if not found then return '{"error":"forbidden"}'; end if;
  if p_client is not null and (p_action not in ('read','finish') or not exists(
    select 1 from training_private.fitbit_grants g
      join auth.oauth_consents c on c.id=g.consent_id and c.granted_at=g.consent_time
        and c.client_id=g.client_id and c.user_id=g.user_id
      join auth.oauth_clients a on a.id=c.client_id
      where g.user_id=p_user and g.client_id=p_client and c.revoked_at is null and a.deleted_at is null
    )) then return '{"error":"sharing"}'; end if;

  select * into link from training_private.fitbit_links where user_id=p_user for update;
  if p_action='connect' then
    if link.user_id is not null then return '{"error":"connected"}'; end if;
    token:=p_args->>'token';
    if token is null or length(token) not between 1 and 8192 then raise exception 'Missing credential'; end if;
    sid:=vault.create_secret(token);
    insert into training_private.fitbit_links(user_id,secret_id,valid_until,sleep,vitals)
      values(p_user,sid,(p_args->>'until')::timestamptz,(p_args->>'sleep')::boolean,(p_args->>'vitals')::boolean);
    return '{"ok":true}';
  elsif p_action='status' then
    select coalesce(jsonb_agg(jsonb_build_object('client',c.client_id,'consent',c.id,
      'enabled',g.consent_id is not null)), '[]'::jsonb) into choices
      from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
      left join training_private.fitbit_grants g on g.user_id=c.user_id and g.client_id=c.client_id
        and g.consent_id=c.id and g.consent_time=c.granted_at
      where c.user_id=p_user and c.revoked_at is null and a.deleted_at is null;
    return jsonb_build_object('connected',link.user_id is not null,'connectedAt',link.connected_at,
      'checkedAt',link.checked_at,'validUntil',link.valid_until,'sleep',link.sleep,'vitals',link.vitals,'grants',choices);
  end if;
  if link.user_id is null then return '{"error":"disconnected"}'; end if;
  if p_action='share' then
    select c.* into consent from auth.oauth_consents c join auth.oauth_clients a on a.id=c.client_id
      where c.id=(p_args->>'consent')::uuid and c.user_id=p_user and c.revoked_at is null and a.deleted_at is null;
    if not found or jsonb_typeof(p_args->'enabled') is distinct from 'boolean'
      then return '{"error":"invalid"}'; end if;
    delete from training_private.fitbit_grants where user_id=p_user and client_id=consent.client_id;
    if (p_args->>'enabled')::boolean then
      insert into training_private.fitbit_grants values(p_user,consent.client_id,consent.id,consent.granted_at);
    end if;
    return '{"ok":true}';
  elsif p_action in ('read','disconnect') then
    select decrypted_secret into token from vault.decrypted_secrets where id=link.secret_id;
    if p_action='disconnect' then
      delete from training_private.fitbit_links where user_id=p_user;
    end if;
    return jsonb_build_object('token',token,'version',link.secret_id,'sleep',link.sleep,'vitals',link.vitals);
  elsif p_action='finish' then
    -- Don't deliver a result after disconnect, re-link or revocation during a Google request.
    if (p_args->>'version')::uuid is distinct from link.secret_id then return '{"error":"disconnected"}'; end if;
    if nullif(p_args->>'token','') is not null then
      perform vault.update_secret(link.secret_id,p_args->>'token');
    end if;
    update training_private.fitbit_links set checked_at=now() where user_id=p_user;
    return '{"ok":true}';
  end if;
  return '{"error":"invalid"}';
end;
$$;
create function public.fitbit_action(p_user uuid,p_session uuid,p_client uuid,p_action text,p_args jsonb)
returns jsonb language sql security invoker set search_path='' as $$
  select training_private.fitbit_action(p_user,p_session,p_client,p_action,p_args);
$$;
revoke all on function training_private.fitbit_action(uuid,uuid,uuid,text,jsonb),
  public.fitbit_action(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function training_private.fitbit_action(uuid,uuid,uuid,text,jsonb),
  public.fitbit_action(uuid,uuid,uuid,text,jsonb) to service_role;
commit;
