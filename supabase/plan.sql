-- Planning (Plan → Buy → Ship → Store → Deliver): Business Central "Planning Availability" uploads and expenses
-- recorded on a supplier PO or a customer order. Nothing else in the portal reads or changes these tables.
create table if not exists public.plan_snapshots (
  id          uuid primary key default gen_random_uuid(),
  filename    text,
  report_date date,
  items       jsonb not null default '[]',   -- [{ sku, name, avail, rows: [{ date, supplier, customer, gross, planned, scheduled, balance, type, doc }] }]
  stats       jsonb default '{}',
  created_by  text,
  created_at  timestamptz not null default now()
);
create index if not exists plan_snapshots_created_idx on public.plan_snapshots (created_at desc);
alter table public.plan_snapshots enable row level security;

create table if not exists public.plan_expenses (
  id          uuid primary key default gen_random_uuid(),
  scope       text not null,                 -- po · so
  ref         text not null,                 -- PO number / customer order (SO) number
  category    text,                          -- freight · trucking · customs · inspection · warehouse · samples · packaging · other
  amount      numeric not null,
  currency    text not null default 'USD',
  date        date,
  vendor      text,
  note        text,
  created_by  text,
  created_at  timestamptz not null default now()
);
create index if not exists plan_expenses_ref_idx on public.plan_expenses (scope, ref);
alter table public.plan_expenses enable row level security;
