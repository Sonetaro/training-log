begin;

-- OAuth clients can only read the projection below, never the raw sync store.
create policy interactive_sessions_only on public.training_items as restrictive
for select to authenticated using (((select auth.jwt()) ->> 'client_id') is null);

alter function training_private.save_training_item(text,jsonb,bigint) rename to save_interactive_item;
revoke all on function training_private.save_interactive_item(text,jsonb,bigint) from public, anon, authenticated;
create function training_private.save_training_item(p_item_key text, p_payload jsonb, p_base_revision bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'Read only' using errcode = '42501';
  end if;
  return training_private.save_interactive_item(p_item_key, p_payload, p_base_revision);
end;
$$;
revoke all on function training_private.save_training_item(text,jsonb,bigint) from public, anon;
grant execute on function training_private.save_training_item(text,jsonb,bigint) to authenticated;

create function training_private.read_my_workouts(p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  claims jsonb := auth.jwt();
  result jsonb;
begin
  if owner_id is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  if claims ->> 'client_id' is not null and not exists (
    select 1 from auth.oauth_consents c join auth.sessions s
      on s.oauth_client_id = c.client_id and s.user_id = c.user_id
    where c.user_id = owner_id and c.revoked_at is null
      and c.client_id = (claims ->> 'client_id')::uuid and s.id = (claims ->> 'session_id')::uuid
      and (s.not_after is null or s.not_after > now())
  ) then raise exception 'Consent required' using errcode = '42501'; end if;
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to)
     or p_to < p_from or p_to - p_from > 30 then
    raise exception 'Specify 1 to 31 days' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'date', t.payload ->> 'date',
    'menu', coalesce(t.payload ->> 'menuLabel', case when t.payload ->> 'mode' in ('A','B','C') then t.payload ->> 'mode' end),
    'exercise', e.obj ->> 'name', 'bodyweight', e.obj -> 'bodyweight',
    'set', s.n, 'kg', nullif(s.obj ->> 'w','')::numeric, 'reps', v.reps,
    'time', case when s.obj ->> 'recordedAt' ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$' then s.obj ->> 'recordedAt' end
  )) order by t.payload ->> 'date', t.item_key, e.n, s.n), '[]'::jsonb) into result
  from public.training_items t
  cross join lateral jsonb_array_elements(t.payload -> 'exercises') with ordinality e(obj,n)
  cross join lateral jsonb_array_elements(e.obj -> 'sets') with ordinality s(obj,n)
  cross join lateral (select nullif(s.obj ->> 'r','')::numeric as reps) v
  where t.user_id = owner_id and not t.deleted and t.item_key like 'record:%'
    and t.payload ->> 'date' between to_char(p_from,'YYYY-MM-DD') and to_char(p_to,'YYYY-MM-DD')
    and v.reps > 0 and trunc(v.reps) = v.reps
    and ((e.obj ->> 'bodyweight')::boolean or nullif(s.obj ->> 'w','')::numeric >= 0);
  return result;
end;
$$;
create function public.read_my_workouts(p_from date, p_to date)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select training_private.read_my_workouts(p_from, p_to);
$$;
revoke all on function training_private.read_my_workouts(date,date), public.read_my_workouts(date,date) from public, anon;
grant execute on function training_private.read_my_workouts(date,date), public.read_my_workouts(date,date) to authenticated;
commit;
