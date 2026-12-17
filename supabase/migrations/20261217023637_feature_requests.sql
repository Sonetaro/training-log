begin;

create table training_private.feature_requests (
  id bigint generated always as identity primary key,
  author uuid not null references auth.users(id) on delete cascade,
  submission uuid not null,
  body text not null check (length(body) between 1 and 1000 and body ~ '[^[:space:]　]'),
  status text not null default '未検討' check (status in ('未検討', '採用', '保留', '実装済み')),
  revision integer not null default 1,
  created_at timestamptz not null default now(),
  unique (author, submission)
);
create index feature_requests_by_author on training_private.feature_requests(author, id desc);
alter table training_private.feature_requests enable row level security;
create policy requests_via_function_only on training_private.feature_requests
  as restrictive for all to anon, authenticated using (false) with check (false);
revoke all on training_private.feature_requests from public, anon, authenticated;

create function training_private.feature_requests(
  p_action text, p_submission uuid, p_body text, p_id bigint, p_revision integer, p_status text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  is_owner boolean;
  items jsonb;
  saved training_private.feature_requests%rowtype;
begin
  if actor is null or auth.jwt() ->> 'client_id' is not null or not exists (
    select 1 from auth.sessions s join auth.users u on u.id = s.user_id
    where s.id = (auth.jwt() ->> 'session_id')::uuid and s.user_id = actor
      and s.oauth_client_id is null and (s.not_after is null or s.not_after > now())
      and u.deleted_at is null and u.email_confirmed_at is not null
      and (u.banned_until is null or u.banned_until <= now())
  ) then
    raise exception 'Interactive login required' using errcode = '42501';
  end if;

  select exists (select 1 from training_private.invite_roles where user_id = actor and role = 'owner')
    into is_owner;

  if p_action = 'submit' then
    if p_submission is null or p_body is null or length(p_body) > 1000 or p_body !~ '[^[:space:]　]' then
      raise exception 'Invalid request' using errcode = '22023';
    end if;
    -- Reuse the original result after a timeout, even if it has since been reviewed.
    insert into training_private.feature_requests(author, submission, body)
      values (actor, p_submission, p_body)
      on conflict (author, submission) do nothing;
    select * into strict saved from training_private.feature_requests
      where author = actor and submission = p_submission;
    if saved.body <> p_body then raise exception 'Submission mismatch' using errcode = '22023'; end if;
    return jsonb_build_object('id', saved.id);
  elsif p_action = 'review' then
    if not is_owner then raise exception 'Owner required' using errcode = '42501'; end if;
    update training_private.feature_requests set status = p_status, revision = revision + 1
      where id = p_id and revision = p_revision returning * into saved;
    if not found then return jsonb_build_object('conflict', true); end if;
    return jsonb_build_object('status', saved.status, 'revision', saved.revision);
  elsif p_action is distinct from 'list' then
    raise exception 'Unknown action' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(item order by item.id desc), '[]'::jsonb) into items
  from (
    select r.id, r.body, r.status, r.revision, r.created_at, case when is_owner then u.email end as email
    from training_private.feature_requests r join auth.users u on u.id = r.author
    where (is_owner or r.author = actor) and (p_id is null or r.id < p_id)
    order by r.id desc limit 21
  ) item;
  return jsonb_build_object('owner', is_owner, 'items', items - 20, 'more', jsonb_array_length(items) > 20);
end;
$$;

create function public.feature_requests(
  p_action text, p_submission uuid default null, p_body text default null,
  p_id bigint default null, p_revision integer default null, p_status text default null
) returns jsonb language sql security invoker set search_path = '' as $$
  select training_private.feature_requests(p_action, p_submission, p_body, p_id, p_revision, p_status);
$$;
revoke all on function public.feature_requests(text,uuid,text,bigint,integer,text),
  training_private.feature_requests(text,uuid,text,bigint,integer,text) from public, anon;
grant execute on function public.feature_requests(text,uuid,text,bigint,integer,text),
  training_private.feature_requests(text,uuid,text,bigint,integer,text) to authenticated;
commit;
