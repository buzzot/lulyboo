-- Warehouse lead role: like the Warehouse manager, without supplier names or supplier documents.
alter table public.staff_users drop constraint if exists staff_users_role_check;
alter table public.staff_users add constraint staff_users_role_check check (role in ('admin','director','manager','accountant','development','warehouse','whmanager','whlead','inspector'));
