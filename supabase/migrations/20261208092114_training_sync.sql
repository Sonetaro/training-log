-- Applied to the hosted project as migration 20261208092114 (training_sync).
begin;

create schema if not exists training_private;
revoke all on schema training_private from public, anon, authenticated;
grant usage on schema training_private to authenticated;

create table public.training_items (
  user_id uuid not null references auth.users(id) on delete cascade,
  item_key text not null check (item_key = 'menus' or item_key ~ '^record:.{1,80}$'),
  payload jsonb,
  deleted boolean not null default false,
  revision bigint not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, item_key),
  check ((deleted and payload is null) or (not deleted and payload is not null and jsonb_typeof(payload) = 'object')),
  check (octet_length(payload::text) <= 262144)
);

alter table public.training_items enable row level security;
create policy training_items_read_own on public.training_items for select to authenticated using ((select auth.uid()) = user_id);
revoke all on public.training_items from anon, authenticated;
grant select on public.training_items to authenticated;
grant all on public.training_items to service_role;

create function training_private.training_valid_payload(p_key text, p_payload jsonb)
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
  if p_key = 'menus' then
    foreach mode in array array['A', 'B'] loop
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
  if p_key not like 'record:%' or p_payload ->> 'id' is distinct from substr(p_key, 8) or coalesce(p_payload ->> 'mode', '') not in ('A', 'B') then return false; end if;
  if coalesce(p_payload ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' or (p_payload ->> 'date')::date::text <> p_payload ->> 'date' then return false; end if;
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

create function training_private.save_training_item(p_item_key text, p_payload jsonb, p_base_revision bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  saved public.training_items;
begin
  if owner_id is null then raise exception 'Authentication required' using errcode = '42501'; end if;
  if p_item_key is null or length(p_item_key) > 87 or not (p_item_key = 'menus' or p_item_key ~ '^record:.{1,80}$') or p_base_revision is null or p_base_revision < 0 or not training_private.training_valid_payload(p_item_key, p_payload) then raise exception 'Invalid training data' using errcode = '22023'; end if;
  if p_base_revision = 0 then
    insert into public.training_items (user_id, item_key, payload, deleted)
    values (owner_id, p_item_key, p_payload, p_payload is null)
    on conflict (user_id, item_key) do nothing returning * into saved;
  else
    update public.training_items set payload = p_payload, deleted = p_payload is null, revision = revision + 1, updated_at = now()
    where user_id = owner_id and item_key = p_item_key and revision = p_base_revision returning * into saved;
  end if;
  if saved.user_id is not null then return jsonb_build_object('ok', true, 'item', to_jsonb(saved)); end if;
  select * into saved from public.training_items where user_id = owner_id and item_key = p_item_key;
  if saved.user_id is null then raise exception 'Sync item missing' using errcode = 'P0002'; end if;
  return jsonb_build_object('ok', false, 'item', to_jsonb(saved));
end;
$$;

-- Only this invoker wrapper is exposed to the REST API. The internal writer
-- derives ownership from auth.uid() and is deliberately unavailable to anon.
create function public.save_training_item(p_item_key text, p_payload jsonb, p_base_revision bigint)
returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.save_training_item(p_item_key, p_payload, p_base_revision);
$$;

revoke all on function training_private.training_valid_payload(text, jsonb) from public, anon, authenticated;
revoke all on function training_private.save_training_item(text, jsonb, bigint) from public, anon;
grant execute on function training_private.save_training_item(text, jsonb, bigint) to authenticated;
revoke all on function public.save_training_item(text, jsonb, bigint) from public, anon;
grant execute on function public.save_training_item(text, jsonb, bigint) to authenticated;

-- The dashboard's automatic RLS event trigger does not need client execution.
do $$ begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end $$;

create view public.training_log_sets with (security_invoker = true) as
select t.user_id, t.item_key, t.payload ->> 'date' as training_date, t.payload ->> 'mode' as menu,
  e.value ->> 'name' as exercise, (e.value ->> 'bodyweight')::boolean as bodyweight,
  s.ordinality as set_number, s.value ->> 'w' as weight, s.value ->> 'r' as reps,
  s.value ->> 'recordedAt' as recorded_at, t.updated_at as synced_at
from public.training_items t
cross join lateral jsonb_array_elements(t.payload -> 'exercises') e(value)
cross join lateral jsonb_array_elements(e.value -> 'sets') with ordinality s(value, ordinality)
where not t.deleted and t.item_key like 'record:%';

revoke all on public.training_log_sets from anon;
grant select on public.training_log_sets to authenticated, service_role;

commit;
