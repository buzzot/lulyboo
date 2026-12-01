-- Warehouse users can sign in with username + password only (no email).
-- The unique index on lower(email) stays: several NULL emails are allowed.
alter table public.staff_users alter column email drop not null;
