-- All password reset paths change password_hash. Invalidate linked grants atomically.
create or replace function revoke_nexus_grants() returns trigger language plpgsql as $$
begin
  update mcp_tokens set revoked_at=now() where user_id=new.id and revoked_at is null;
  update oauth_tokens set revoked_at=now() where user_id=new.id and revoked_at is null;
  delete from oauth_codes where user_id=new.id;
  return new;
end $$;
drop trigger if exists nexus_password_changed on users;
create trigger nexus_password_changed after update of password_hash on users
for each row when (old.password_hash is distinct from new.password_hash)
execute function revoke_nexus_grants();
