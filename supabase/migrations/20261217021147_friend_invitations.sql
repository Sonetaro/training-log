begin;

create table training_private.invite_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'inviter'))
);
create unique index invite_single_owner on training_private.invite_roles (role) where role = 'owner';

create table training_private.invite_attempts (
  sender uuid not null references auth.users(id) on delete cascade,
  recipient_hash bytea not null,
  attempted_at timestamptz not null default now()
);
create index invite_attempts_sender on training_private.invite_attempts (sender, attempted_at);
alter table training_private.invite_roles enable row level security;
alter table training_private.invite_attempts enable row level security;
revoke all on training_private.invite_roles, training_private.invite_attempts from public, anon, authenticated;

-- Only the invitation function on the server may call this, after checking the JWT.
create function training_private.invitation_action(p_user uuid, p_session uuid, p_action text, p_email text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  address text := lower(btrim(p_email));
  target uuid;
  invitees jsonb;
  recipient bytea;
begin
  if not exists (
    select 1 from auth.sessions s join auth.users u on u.id = s.user_id
    where s.id = p_session and s.user_id = p_user and s.oauth_client_id is null
      and (s.not_after is null or s.not_after > now()) and u.email_confirmed_at is not null
      and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now())
  ) then
    return jsonb_build_object('error', 'unauthorized');
  end if;

  select role into actor_role from training_private.invite_roles where user_id = p_user for update;
  if actor_role is null then
    if p_action = 'status' then return jsonb_build_object('role', 'member'); end if;
    return jsonb_build_object('error', 'forbidden');
  end if;

  if p_action = 'invite' then
    -- Serialize the very short reservation, never the outgoing email request.
    perform pg_advisory_xact_lock(172309, 1);
    delete from training_private.invite_attempts where attempted_at < now() - interval '1 hour';
    recipient := sha256(convert_to(address, 'UTF8'));
    if exists (select 1 from training_private.invite_attempts
               where recipient_hash = recipient and attempted_at > now() - interval '60 seconds')
       or (select count(*) from training_private.invite_attempts where sender = p_user) >= 5 then
      return jsonb_build_object('error', 'limited');
    end if;
    insert into training_private.invite_attempts(sender, recipient_hash) values (p_user, recipient);
    if exists (select 1 from auth.users where lower(email) = address and email_confirmed_at is not null
               and deleted_at is null and is_sso_user = false) then
      return jsonb_build_object('status', 'registered');
    end if;
    return jsonb_build_object('status', 'reserved');
  elsif p_action in ('grant', 'revoke') then
    if actor_role <> 'owner' then return jsonb_build_object('error', 'forbidden'); end if;
    select id into target from auth.users where lower(email) = address and email_confirmed_at is not null
      and deleted_at is null and is_sso_user = false;
    if target is null or target = p_user then return jsonb_build_object('error', 'invalid_target'); end if;
    if p_action = 'grant' then
      insert into training_private.invite_roles(user_id, role) values (target, 'inviter')
        on conflict (user_id) do nothing;
    else
      delete from training_private.invite_roles where user_id = target and role = 'inviter';
    end if;
  elsif p_action is distinct from 'status' then
    return jsonb_build_object('error', 'invalid');
  end if;

  if actor_role = 'owner' then
    select coalesce(jsonb_agg(u.email order by u.email), '[]'::jsonb) into invitees
      from training_private.invite_roles r join auth.users u on u.id = r.user_id
      where r.role = 'inviter';
    return jsonb_build_object('role', actor_role, 'inviters', invitees);
  end if;
  return jsonb_build_object('role', actor_role);
end;
$$;

create function public.invitation_action(p_user uuid, p_session uuid, p_action text, p_email text)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.invitation_action(p_user, p_session, p_action, p_email);
$$;
revoke all on function public.invitation_action(uuid,uuid,text,text),
  training_private.invitation_action(uuid,uuid,text,text) from public, anon, authenticated;
grant usage on schema training_private to service_role;
grant execute on function public.invitation_action(uuid,uuid,text,text),
  training_private.invitation_action(uuid,uuid,text,text) to service_role;
commit;
