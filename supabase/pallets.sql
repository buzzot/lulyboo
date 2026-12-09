-- Cartons per pallet on products: calculated (carton size), set by us, actual (from receiving)
alter table public.products add column if not exists pallet_ctns_calc integer;
alter table public.products add column if not exists pallet_ctns_set integer;
alter table public.products add column if not exists pallet_ctns_actual integer;
alter table public.products add column if not exists pallet_actual_info jsonb;
