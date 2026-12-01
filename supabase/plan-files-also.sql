-- One file, several shipping documents (e.g. a CI & PL in one PDF linked to other checklist items).
-- Commercial invoice + packing list together need nothing (stored as "Invoice & packing list");
-- this column is for other combinations (e.g. B/L that is also the warehouse receipt).
alter table public.plan_files add column if not exists also text[] not null default '{}';
