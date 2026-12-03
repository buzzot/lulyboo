-- Accountant: duty payments per customs entry (CBP 7501). Freight payments use freight_actuals.payments (already there).
-- Safe to run more than once.
alter table public.customs_entries add column if not exists duty_payments jsonb not null default '[]';  -- [{ date, amount, ref, files, by, at }]
alter table public.customs_entries add column if not exists duty_due      date;                       -- set by hand; else 10 working days after entry
notify pgrst, 'reload schema';
