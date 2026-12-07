-- One truck, several POs: orders with the same carrier load # (load_no) leave together.
-- The BOL # and the BOL the office got (PDF or photo) go on each order of the truck.
alter table public.outbound_orders add column if not exists bol_no text;
alter table public.outbound_orders add column if not exists bol_file jsonb;
