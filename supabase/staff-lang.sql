-- Staff: default language for the warehouse screens ('en' or 'es'). Safe to run more than once.
alter table public.staff_users add column if not exists lang text not null default 'en';
notify pgrst, 'reload schema';
