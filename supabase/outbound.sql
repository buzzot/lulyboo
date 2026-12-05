-- Outbound shipments: retail orders picked up from our warehouse (Shipping on the warehouse phones, Outbound shipments in the office).
-- Run once in Supabase → SQL Editor.
create table if not exists public.outbound_orders (
  id            uuid primary key default gen_random_uuid(),
  customer      text,
  so_no         text,
  po_no         text,
  order_date    date,
  ship_date     date,                                  -- requested ship date
  pickup_date   date,
  pickup_time   text,
  routing       text,                                  -- e.g. RTS ID: 42640977
  load_no       text,                                  -- carrier load #
  carrier       text,
  trailer       text,
  notes         text,
  plan_ctns     integer,                               -- routing plan the customer approved
  plan_plt      integer,
  plan_lb       integer,
  lines         jsonb not null default '[]',           -- [{ id, sku, name, qty, upc (pcs per carton), ctns }]
  status        text not null default 'planned',       -- planned | building | loading | shipped
  pallets       jsonb not null default '[]',           -- [{ n, items: [{ line, ctns }], ctns, lb, h, photo, at, by, loaded, loaded_at, loaded_by }]
  load          jsonb not null default '{}',           -- { started_at, truck: [photos], papers: [photos], trailer, seal, note }
  result        jsonb,                                 -- { ctns, plt, lb, diffs } when shipped
  log           jsonb not null default '[]',
  started_at    timestamptz, started_by text,
  shipped_at    timestamptz, shipped_by text,
  created_by    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists outbound_orders_pickup_idx on public.outbound_orders (pickup_date);
create index if not exists outbound_orders_so_idx on public.outbound_orders (so_no);
alter table public.outbound_orders enable row level security;
