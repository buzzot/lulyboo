-- Inspection calendar: the supplier picks the earliest date first (14 days before ready), you review it (24 h),
-- then it goes to the inspection company. Inspection company logins (role Inspector) see only their own inspections.
alter table public.inspections add column if not exists supplier_date date;
alter table public.inspections add column if not exists asked_at timestamptz;
alter table public.inspections add column if not exists asked_reminded_at timestamptz;
alter table public.inspections add column if not exists review_until timestamptz;
alter table public.inspections add column if not exists hold boolean not null default false;
alter table public.inspection_companies add column if not exists is_default boolean not null default false;
alter table public.suppliers add column if not exists inspection_company_id uuid;
alter table public.staff_users add column if not exists inspection_company_id uuid;
alter table public.settings add column if not exists inspection_auto_ask boolean not null default false;
