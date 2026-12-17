-- Only an interactive approval enables sharing. Existing consents stay unchanged.
create or replace function training_private.menu_edit_access(p_consent uuid, p_allow boolean)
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
    if not p_allow then
      raise exception 'Menu sharing follows connection' using errcode = '22023';
    end if;
    -- Retrying the same approval must not invalidate its pending preview.
    insert into training_private.menu_grants as g(user_id,client_id,consent_id,consent_time)
      values(owner_id,consent.client_id,consent.id,consent.granted_at)
      on conflict(user_id,client_id) do update set
        consent_id = excluded.consent_id, consent_time = excluded.consent_time,
        proposal_id = null, proposal_session = null, expires_at = null,
        base_revision = null, proposed = null
      where (g.consent_id,g.consent_time) is distinct from (excluded.consent_id,excluded.consent_time);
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
