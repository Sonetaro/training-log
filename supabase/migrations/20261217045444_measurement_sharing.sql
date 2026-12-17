begin;

-- A new or renewed OAuth consent needs separate approval for measurements.
create table training_private.measurement_grants (
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id uuid not null,
  consent_id uuid not null,
  consent_time timestamptz not null,
  primary key (user_id, client_id)
);
alter table training_private.measurement_grants enable row level security;
revoke all on training_private.measurement_grants from public, anon, authenticated;
create policy no_direct_access on training_private.measurement_grants for all using (false) with check (false);

-- Only the interactive app can manage the calling user's grants.
create function training_private.measurement_sharing(p_consent uuid, p_allow boolean)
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
    raise exception 'Invalid sharing settings' using errcode = '22023';
  end if;
  if p_consent is not null then
    select c.* into consent from auth.oauth_consents c
      where c.id = p_consent and c.user_id = owner_id and c.revoked_at is null;
    if not found then raise exception 'Consent required' using errcode = '42501'; end if;
    if p_allow then
      insert into training_private.measurement_grants(user_id,client_id,consent_id,consent_time)
        values(owner_id,consent.client_id,consent.id,consent.granted_at)
        on conflict(user_id,client_id) do update
        set consent_id = excluded.consent_id, consent_time = excluded.consent_time;
    else
      delete from training_private.measurement_grants g
        where g.user_id = owner_id and g.client_id = consent.client_id;
    end if;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'client',c.client_id, 'consent',c.id, 'enabled',g.consent_id is not null
  )), '[]'::jsonb) into result
    from auth.oauth_consents c left join training_private.measurement_grants g
      on g.user_id = c.user_id and g.client_id = c.client_id
      and g.consent_id = c.id and g.consent_time = c.granted_at
    where c.user_id = owner_id and c.revoked_at is null;
  return result;
end;
$$;

create function training_private.read_my_measurements(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  claims jsonb := auth.jwt();
  result jsonb;
begin
  if owner_id is null or not exists (
    select 1 from auth.oauth_consents c
    join auth.sessions s on s.user_id = c.user_id and s.oauth_client_id = c.client_id
    join auth.oauth_clients a on a.id = c.client_id and a.deleted_at is null
    join training_private.measurement_grants g on g.user_id = c.user_id and g.client_id = c.client_id
      and g.consent_id = c.id and g.consent_time = c.granted_at
    where c.user_id = owner_id and c.revoked_at is null
      and c.client_id = (claims ->> 'client_id')::uuid and s.id = (claims ->> 'session_id')::uuid
      and (s.not_after is null or s.not_after > now())
  ) then raise exception 'Measurement consent required' using errcode = '42501'; end if;
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to)
     or p_to < p_from or p_to - p_from > 30 then
    raise exception 'Specify 1 to 31 days' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'date',m.measured_on, 'weight_kg',m.weight_kg,
    'body_fat_pct',m.body_fat_pct, 'muscle_kg',m.muscle_kg
  ) order by m.measured_on), '[]'::jsonb) into result
    from public.body_measurements m
    where m.user_id = owner_id and m.measured_on between p_from and p_to;
  return result;
end;
$$;

create function public.measurement_sharing(p_consent uuid default null, p_allow boolean default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.measurement_sharing(p_consent,p_allow);
$$;
create function public.read_my_measurements(p_from date, p_to date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select training_private.read_my_measurements(p_from,p_to);
$$;
revoke all on function training_private.measurement_sharing(uuid,boolean), public.measurement_sharing(uuid,boolean),
  training_private.read_my_measurements(date,date), public.read_my_measurements(date,date) from public, anon;
grant execute on function training_private.measurement_sharing(uuid,boolean), public.measurement_sharing(uuid,boolean),
  training_private.read_my_measurements(date,date), public.read_my_measurements(date,date) to authenticated;
commit;
