-- Staff role "Warehouse manager": Warehouse page, Receiving, price-free shipment view; adds documents, can't delete. Run once.
alter table public.staff_users drop constraint if exists staff_users_role_check;
alter table public.staff_users add constraint staff_users_role_check check (role in ('admin','director','manager','accountant','development','warehouse','whmanager'));
