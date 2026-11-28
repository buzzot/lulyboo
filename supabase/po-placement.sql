-- PO placement + notifications (run once in Supabase → SQL Editor).
create table if not exists public.po_placements (
  id             uuid primary key default gen_random_uuid(),
  po             text not null,
  supplier_id    uuid references public.suppliers(id) on delete set null,
  supplier_name  text,
  status         text not null default 'awaiting',   -- awaiting | confirmed | changes | replied | revised | approved | cancelled
  version        int  not null default 1,
  lines          jsonb not null default '[]',        -- our current lines: po, sku, product, qty, unit_price, currency, ready_date, cbm, cartons
  versions       jsonb not null default '[]',        -- earlier versions [{ v, lines, at }]
  proposed       jsonb,                              -- the supplier's changes per line [{ ...line, changes: [{ field, from, to }] }]
  docs           jsonb not null default '{}',        -- { po, signed_po, pi } files
  thread         jsonb not null default '[]',        -- every email both ways, with files (hidden until opened)
  summary        text, questions jsonb default '[]',
  sent_at timestamptz, last_reply_at timestamptz, approved_at timestamptz, approved_by text,
  reminders int not null default 0, reminded jsonb not null default '[]',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists po_placements_po_idx on public.po_placements (po);
alter table public.po_placements enable row level security;

create table if not exists public.notifications (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null,
  title       text not null,
  body        text,
  link        text,
  ref         text,                                  -- e.g. the placement id: cleared when it no longer needs you
  action      boolean not null default true,         -- needs your action (vs. just information)
  read_at     timestamptz,
  done_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists notifications_unread_idx on public.notifications (read_at) where read_at is null;
alter table public.notifications enable row level security;
