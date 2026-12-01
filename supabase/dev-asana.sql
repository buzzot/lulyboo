-- Development projects: link to the matching Asana project (internal only, never shown to suppliers).
alter table public.dev_projects add column if not exists asana_url text;
