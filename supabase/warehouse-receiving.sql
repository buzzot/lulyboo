-- Warehouse receiving (phone / tablet): arrival photos, pallet counts per packing-list line, the count report.
-- And the staff role "warehouse" (Receiving only). Run once in Supabase → SQL Editor.
alter table public.staff_users drop constraint if exists staff_users_role_check;
alter table public.staff_users add constraint staff_users_role_check check (role in ('admin','director','manager','accountant','development','warehouse','whmanager'));

create table if not exists public.wh_receipts (
  id            uuid primary key default gen_random_uuid(),
  container_id  uuid not null references public.plan_containers(id) on delete cascade,
  title         text,
  status        text not null default 'unloading',   -- unloading | submitted | reviewed
  seal_no       text,
  seal_off      boolean not null default false,       -- seal read at arrival differs from the shipping documents
  arrival       jsonb not null default '{}',          -- { container: [photos], papers: [photos], at, by }
  lines         jsonb not null default '[]',          -- [{ id (PO line), po, sku, name, expected, pallets: [{ n, ctns, loose, photo, at, by }], note, photos }]
  report        jsonb,                                -- { at, by, note, expected, got, pallets, diffs: [...] }
  log           jsonb not null default '[]',
  reminded      jsonb not null default '[]',
  started_at    timestamptz, started_by text,
  submitted_at  timestamptz, submitted_by text,
  reviewed_at   timestamptz, reviewed_by text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists wh_receipts_container_idx on public.wh_receipts (container_id);
alter table public.wh_receipts enable row level security;


-- Added later (safe to run again on an existing table)
alter table public.wh_receipts add column if not exists seal_off boolean not null default false;
