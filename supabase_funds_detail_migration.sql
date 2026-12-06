-- הזנת כספים בהיסטוריה: adds funds_detail (jsonb) to history + st_history.
-- The close RPC (event_expense_close_snapshot and its st_ clone) inserts any
-- supplied key that matches an existing column, so adding the column is the
-- ONLY DB change needed. No RPC replacement, no data touched.
-- Run once in the Supabase SQL Editor. Safe to re-run (IF NOT EXISTS).
begin;

alter table public.history add column if not exists funds_detail jsonb;

do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'st_history'
  ) then
    alter table public.st_history add column if not exists funds_detail jsonb;
  else
    raise notice 'st_history not found - skipped (run the shulchan migration first)';
  end if;
end $$;

commit;
