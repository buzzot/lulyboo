-- Which shipment(s) a supplier document belongs to. A split PO ships in parts; each part has its own
-- commercial invoice and packing list, so a file is tied to the container it was confirmed for.
alter table public.plan_files add column if not exists containers text[] not null default '{}';
