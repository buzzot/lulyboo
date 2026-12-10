-- Outbound: orders closed with the signed BOL (no warehouse records) — the AI's BOL check and its warnings
alter table public.outbound_orders add column if not exists bol_check jsonb;
