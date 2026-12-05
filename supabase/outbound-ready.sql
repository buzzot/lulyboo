-- Shipping: "Ready" (assembled, where the pallets stand) and labels printed. Run once in Supabase → SQL Editor.
alter table public.outbound_orders add column if not exists spot       text;          -- e.g. Dock 2 / Back left
alter table public.outbound_orders add column if not exists ready_at   timestamptz;
alter table public.outbound_orders add column if not exists ready_by   text;
alter table public.outbound_orders add column if not exists labels_at  timestamptz;   -- labels printed (office, or "Labels Made" in the order system)
alter table public.outbound_orders add column if not exists labels_by  text;
