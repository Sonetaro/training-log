begin;
create policy invite_roles_server_only on training_private.invite_roles
  as restrictive for all to anon, authenticated using (false) with check (false);
create policy invite_attempts_server_only on training_private.invite_attempts
  as restrictive for all to anon, authenticated using (false) with check (false);
alter table training_private.invite_attempts add primary key (sender, attempted_at, recipient_hash);
drop index training_private.invite_attempts_sender;
commit;
