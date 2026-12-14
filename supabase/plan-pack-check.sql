-- PO lines: what the packing list / PO printed vs the item's packaging (cartons, m³, kg are calculated from the packaging).
alter table public.plan_orders add column if not exists pack_check jsonb;
