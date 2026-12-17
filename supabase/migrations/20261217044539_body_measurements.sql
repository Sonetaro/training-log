begin;

-- Keep measurements out of workout exports and the existing OAuth projection.
create table public.body_measurements (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  measured_on date not null check (measured_on between date '1000-01-01' and date '9999-12-31'),
  weight_kg numeric check (weight_kg > 0 and weight_kg < 1000 and scale(weight_kg) <= 2),
  body_fat_pct numeric check (body_fat_pct between 0 and 100 and scale(body_fat_pct) <= 2),
  muscle_kg numeric check (muscle_kg > 0 and muscle_kg < 1000 and scale(muscle_kg) <= 2),
  revision uuid not null default gen_random_uuid(),
  primary key (user_id, measured_on),
  check (num_nonnulls(weight_kg, body_fat_pct, muscle_kg) > 0),
  check (muscle_kg <= weight_kg)
);
alter table public.body_measurements enable row level security;
revoke all on public.body_measurements from public, anon, authenticated;
grant select, delete, insert (measured_on, weight_kg, body_fat_pct, muscle_kg),
  update (weight_kg, body_fat_pct, muscle_kg) on public.body_measurements to authenticated;

create policy own_measurements on public.body_measurements for all to authenticated
  using ((select auth.uid()) = user_id and ((select auth.jwt()) ->> 'client_id') is null)
  with check ((select auth.uid()) = user_id and ((select auth.jwt()) ->> 'client_id') is null);

-- Changing the revision on every write also protects against delete/recreate races.
create function training_private.bump_measurement_revision()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  new.revision := gen_random_uuid();
  return new;
end;
$$;
revoke all on function training_private.bump_measurement_revision() from public, anon, authenticated;
create trigger measurement_revision before update on public.body_measurements
  for each row execute function training_private.bump_measurement_revision();

commit;
