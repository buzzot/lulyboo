-- What the BOL says for each order (cartons, pallets, lb, BOL #). Kept next to the order to compare —
-- the order's own routing plan is never changed by a BOL.
alter table public.outbound_orders add column if not exists bol_plan jsonb;
