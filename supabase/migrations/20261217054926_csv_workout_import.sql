begin;

-- Use the same RLS, revision checks, validation and tombstones as normal records.
-- A batch has a random id and a distinct key per session, never a menu key.
create function public.import_workouts(p_action text, p_batch uuid, p_records jsonb default null, p_seen jsonb default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  prefix text := 'record:csv:' || p_batch::text || ':';
  item record;
  payload jsonb;
  result jsonb;
  snapshot jsonb;
  n integer := 0;
  kept integer := 0;
begin
  if owner_id is null or (auth.jwt() ->> 'client_id') is not null then
    raise exception 'Interactive login required' using errcode = '42501';
  end if;
  if p_batch is null then raise exception 'Missing batch'; end if;
  perform pg_advisory_xact_lock(hashtextextended('workout-import:' || owner_id::text, 0));

  if p_action = 'undo' then
    for item in select item_key, revision from public.training_items
      where user_id = owner_id and starts_with(item_key, prefix) and not deleted
      order by item_key loop
      if item.revision = 1 then
        result := public.save_training_item(item.item_key, null, 1);
        if (result ->> 'ok')::boolean then n := n + 1; else kept := kept + 1; end if;
      else kept := kept + 1;
      end if;
    end loop;
    return jsonb_build_object('removed', n, 'kept', kept);
  end if;

  if p_action is distinct from 'add' or jsonb_typeof(p_records) is distinct from 'array'
      or jsonb_array_length(p_records) not between 1 and 300 or octet_length(p_records::text) > 1500000 then
    raise exception 'Invalid batch' using errcode = '22023';
  end if;
  if exists(select 1 from public.training_items where user_id = owner_id and starts_with(item_key, prefix)) then
    return jsonb_build_object('alreadyProcessed', true);
  end if;
  -- Don't commit a stale preview after a concurrent import from a different device.
  select coalesce(jsonb_object_agg(item_key, revision), '{}'::jsonb) into snapshot
  from public.training_items where user_id = owner_id and not deleted and item_key like 'record:%'
    and training_items.payload ->> 'date' in (select value ->> 'date' from jsonb_array_elements(p_records));
  if snapshot is distinct from p_seen then return jsonb_build_object('changed', true); end if;

  for payload in select value from jsonb_array_elements(p_records) loop
    n := n + 1;
    if payload ->> 'id' is distinct from substr(prefix, 8) || n::text or payload ? 'cycleStep'
      or jsonb_array_length(payload -> 'exercises') = 0 then raise exception 'Invalid imported record'; end if;
    result := public.save_training_item(prefix || n::text, payload, 0);
    if (result ->> 'ok')::boolean is not true then raise exception 'Import collision'; end if;
  end loop;
  return jsonb_build_object('added', n);
end;
$$;
revoke all on function public.import_workouts(text,uuid,jsonb,jsonb) from public, anon;
grant execute on function public.import_workouts(text,uuid,jsonb,jsonb) to authenticated;
commit;
