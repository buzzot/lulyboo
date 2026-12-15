-- Outbound: not enough stock — reported by the warehouse, decided by the warehouse manager / lead (ship short / wait / found).
alter table public.outbound_orders add column if not exists short jsonb;
