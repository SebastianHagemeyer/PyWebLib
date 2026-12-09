-- ===========================================================================
-- PyWebLib migration: raise the program length cap from 50,000 to 200,000
-- characters.
--
-- Bigger games were running into 50k. Must match MAX_CODE_CHARS in publish.js.
-- The cost: the Community page downloads each listed program's full code to
-- draw its thumbnail, so a page of very long programs is heavier to load.
--
-- The original CHECK was written inline in supabase-schema.sql, so Postgres
-- named it for us. Drop whichever check on projects mentions char_length(code),
-- whatever it is called, then add one with a known name.
--
-- Paste the whole file into the Supabase SQL editor and Run. Safe to re-run.
-- ===========================================================================

do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.projects'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%char_length(code)%'
  loop
    execute format('alter table public.projects drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.projects
  add constraint projects_code_length check (char_length(code) <= 200000);

-- Check: expect exactly one row, ending in "<= 200000".
select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.projects'::regclass and contype = 'c'
  and pg_get_constraintdef(oid) ilike '%char_length(code)%';
