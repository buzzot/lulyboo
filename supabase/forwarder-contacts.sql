-- Forwarders: several contacts (name, title, email, phone, role on emails). Run once.
alter table public.forwarders add column if not exists contacts jsonb not null default '[]'::jsonb;
