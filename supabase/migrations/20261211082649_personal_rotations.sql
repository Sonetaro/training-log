-- Keep existing permissions and legacy payloads. New records can snapshot their rotation.
begin;

create or replace function training_private.training_valid_payload(p_key text, p_payload jsonb)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  menu jsonb;
  exercise jsonb;
  s jsonb;
  name text;
  names text[];
  mode text;
  field text;
  v jsonb;
begin
  if p_payload is null then return true; end if;
  if jsonb_typeof(p_payload) <> 'object' or octet_length(p_payload::text) > 262144 then return false; end if;
  if p_payload ? 'rotation' then
    if jsonb_typeof(p_payload -> 'rotation') <> 'array' or jsonb_array_length(p_payload -> 'rotation') not between 1 and 32 then return false; end if;
    for v in select value from jsonb_array_elements(p_payload -> 'rotation') loop
      if jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^([ABC]|M[0-9a-f]{32})$' then return false; end if;
      if p_key = 'menus' and not (p_payload ? (v #>> '{}')) then return false; end if;
    end loop;
  end if;
  if p_key = 'menus' then
    if not (p_payload ? 'rotation') and not (p_payload ?& array['A','B']) then return false; end if;
    if (select count(*) from jsonb_object_keys(p_payload - 'rotation')) not between 1 and 12 then return false; end if;
    for mode in select jsonb_object_keys(p_payload - 'rotation') loop
      if mode !~ '^([ABC]|M[0-9a-f]{32})$' or (not (p_payload ? 'rotation') and mode not in ('A','B','C')) then return false; end if;
      menu := p_payload -> mode;
      if menu is null or jsonb_typeof(menu -> 'label') is distinct from 'string' or length(btrim(menu ->> 'label')) not between 1 and 80 or jsonb_typeof(menu -> 'exercises') is distinct from 'array' then return false; end if;
      if jsonb_array_length(menu -> 'exercises') not between 1 and 30 then return false; end if;
      names := array[]::text[];
      for exercise in select value from jsonb_array_elements(menu -> 'exercises') loop
        if jsonb_typeof(exercise) is distinct from 'array' or jsonb_typeof(exercise -> 0) is distinct from 'string' or jsonb_typeof(exercise -> 1) is distinct from 'number' then return false; end if;
        name := btrim(exercise ->> 0);
        if length(name) not between 1 and 80 or name = any(names) then return false; end if;
        names := array_append(names, name);
        if (exercise ->> 1)::numeric not between 1 and 30 or trunc((exercise ->> 1)::numeric) <> (exercise ->> 1)::numeric then return false; end if;
        if exercise -> 2 is not null and jsonb_typeof(exercise -> 2) <> 'boolean' then return false; end if;
      end loop;
    end loop;
    return true;
  end if;
  if p_key not like 'record:%' or p_payload ->> 'id' is distinct from substr(p_key, 8) or coalesce(p_payload ->> 'mode', '') !~ '^([ABC]|M[0-9a-f]{32})$' then return false; end if;
  if not (p_payload ? 'rotation') and p_payload ->> 'mode' not in ('A','B','C') then return false; end if;
  if p_payload ? 'menuLabel' and (jsonb_typeof(p_payload -> 'menuLabel') <> 'string' or length(btrim(p_payload ->> 'menuLabel')) not between 1 and 80) then return false; end if;
  if coalesce(p_payload ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' or (p_payload ->> 'date')::date::text <> p_payload ->> 'date' then return false; end if;
  if p_payload ? 'cycleStep' and (
    jsonb_typeof(p_payload -> 'cycleStep') is distinct from 'number'
    or p_payload ->> 'cycleStep' !~ '^(0|[1-9][0-9]?)$'
    or p_payload ->> 'mode' is distinct from
      (coalesce(p_payload -> 'rotation', '["A","B","C","B"]'::jsonb) ->> (p_payload ->> 'cycleStep')::integer)
  ) then return false; end if;
  if jsonb_typeof(p_payload -> 'exercises') is distinct from 'array' then return false; end if;
  if jsonb_array_length(p_payload -> 'exercises') > 100 then return false; end if;
  for exercise in select value from jsonb_array_elements(p_payload -> 'exercises') loop
    if jsonb_typeof(exercise -> 'name') is distinct from 'string' or length(btrim(exercise ->> 'name')) not between 1 and 80 or jsonb_typeof(exercise -> 'bodyweight') is distinct from 'boolean' or jsonb_typeof(exercise -> 'sets') is distinct from 'array' then return false; end if;
    if jsonb_array_length(exercise -> 'sets') > 200 then return false; end if;
    for s in select value from jsonb_array_elements(exercise -> 'sets') loop
      foreach field in array array['w', 'r'] loop
        v := s -> field;
        if v is null or jsonb_typeof(v) not in ('number', 'string') then return false; end if;
        if s ->> field <> '' and (length(s ->> field) > 32 or s ->> field !~ '^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$') then return false; end if;
      end loop;
      if s ? 'recordedAt' and (jsonb_typeof(s -> 'recordedAt') <> 'string' or length(s ->> 'recordedAt') > 40) then return false; end if;
    end loop;
  end loop;
  return true;
exception when others then return false;
end;
$$;

commit;
