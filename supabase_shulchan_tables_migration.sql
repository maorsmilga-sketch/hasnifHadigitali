-- השולחן החברי: duplicate of the management page's database, structure only.
-- Creates empty st_* copies of every table the management app uses, clones the
-- RPC functions so they work on the st_* tables, and recreates the two guard
-- triggers. NO data is copied. The original tables are not touched.
-- Shared, NOT duplicated: public.allowed_users and public.is_allowed_user()
-- (the same two admins use both apps).
-- Run once in the Supabase SQL Editor. Rerunnable (uses IF NOT EXISTS / OR REPLACE).
-- After running, tell Instinct and it will verify.

begin;

-- ============================================================
-- 1) Tables: empty structural copies (columns, defaults, identity,
--    indexes, check constraints — no foreign keys, no triggers, no rows)
-- ============================================================
do $$
declare
  t text;
  tables text[] := array[
    'players',
    'current_period',
    'history',
    'withdrawals',
    'debt_log',
    'player_debt_log',
    'coffer_debt_log',
    'blue_table_expenses',
    'blue_table_rakeback',
    'blue_table_tournaments',
    'blue_table_bonuses',
    'blue_table_referrals',
    'rakeback_commitments',
    'standing_expenses',
    'standing_expense_applications',
    'meeting_items',
    'event_expense_events',
    'event_expense_items',
    'event_expense_interest',
    'event_expense_close_runs'
  ];
begin
  foreach t in array tables loop
    execute format(
      'create table if not exists public.st_%I (like public.%I including all)',
      t, t
    );
    execute format('alter table public.st_%I enable row level security', t);
    execute format(
      'drop policy if exists allowed_users_only on public.st_%I', t);
    execute format(
      'create policy allowed_users_only on public.st_%I for all to authenticated using (public.is_allowed_user()) with check (public.is_allowed_user())',
      t);
    execute format(
      'grant select, insert, update, delete on public.st_%I to authenticated', t);
  end loop;
end $$;

-- ============================================================
-- 2) Foreign keys needed by the app's embedded selects
--    (added only where the column exists in the copy)
-- ============================================================
do $$
declare
  fk  text[];
  fks text[][] := array[
    -- child table,             column,               parent table
    array['blue_table_rakeback',    'player_id',           'players'],
    array['blue_table_tournaments', 'player_id',           'players'],
    array['blue_table_bonuses',     'player_id',           'players'],
    array['withdrawals',            'player_id',           'players'],
    array['coffer_debt_log',        'player_id',           'players'],
    array['player_debt_log',        'player_id',           'players'],
    array['blue_table_referrals',   'referring_player_id', 'players'],
    array['blue_table_referrals',   'referred_player_id',  'players'],
    array['event_expense_items',    'event_id',            'event_expense_events'],
    array['event_expense_interest', 'event_id',            'event_expense_events']
  ];
begin
  foreach fk slice 1 in array fks loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public'
        and table_name = 'st_' || fk[1]
        and column_name = fk[2]
    ) and exists (
      select 1 from information_schema.columns
      where table_schema = 'public'
        and table_name = 'st_' || fk[3]
        and column_name = 'id'
    ) then
      execute format(
        'alter table public.st_%I drop constraint if exists %I',
        fk[1], 'st_' || fk[1] || '_' || fk[2] || '_fkey');
      execute format(
        'alter table public.st_%I add constraint %I foreign key (%I) references public.st_%I(id)',
        fk[1], 'st_' || fk[1] || '_' || fk[2] || '_fkey', fk[2], fk[3]);
    else
      raise notice 'skipped FK %.%: column not found in st_%', fk[1], fk[2], fk[1];
    end if;
  end loop;
end $$;

-- ============================================================
-- 3) RPC functions: cloned with every managed identifier renamed
--    to its st_* counterpart, so the clones touch ONLY st_* tables.
--    is_allowed_user / allowed_users stay shared on purpose.
-- ============================================================
do $$
declare
  fn    text;
  t     text;
  foid  oid;
  def   text;
  tables text[] := array[
    'players','current_period','history','withdrawals','debt_log',
    'player_debt_log','coffer_debt_log','blue_table_expenses',
    'blue_table_rakeback','blue_table_tournaments','blue_table_bonuses',
    'blue_table_referrals','rakeback_commitments','standing_expenses',
    'standing_expense_applications','meeting_items','event_expense_events',
    'event_expense_items','event_expense_interest','event_expense_close_runs'
  ];
  funcs text[] := array[
    'apply_standing_expenses',
    'event_expense_authorize',
    'event_expense_close_snapshot',
    'event_expense_delete_interest',
    'event_expense_delete_item',
    'event_expense_guard_legacy_close',
    'event_expense_guard_ordinary',
    'event_expense_save_event',
    'event_expense_save_interest',
    'event_expense_save_item',
    'event_expense_set_attendance'
  ];
begin
  foreach fn in array funcs loop
    for foid in
      select p.oid
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = fn
    loop
      def := pg_get_functiondef(foid);
      -- function-to-function references first (word-boundary safe)
      foreach t in array funcs loop
        def := regexp_replace(def, '\m' || t || '\M', 'st_' || t, 'g');
      end loop;
      -- then table references
      foreach t in array tables loop
        def := regexp_replace(def, '\m' || t || '\M', 'st_' || t, 'g');
      end loop;
      execute def;
      execute format('grant execute on function public.st_%I to authenticated', fn);
    end loop;
  end loop;
end $$;

-- ============================================================
-- 4) Guard triggers on the st_* copies (same behavior as the originals)
-- ============================================================
drop trigger if exists event_expense_guard_ordinary on public.st_blue_table_expenses;
create trigger event_expense_guard_ordinary
  before insert or update or delete on public.st_blue_table_expenses
  for each row execute function public.st_event_expense_guard_ordinary();

drop trigger if exists event_expense_guard_legacy_close on public.st_history;
create trigger event_expense_guard_legacy_close
  before insert on public.st_history
  for each row execute function public.st_event_expense_guard_legacy_close();

commit;

-- ============================================================
-- Verification (run after): should list 20 st_* tables and 11 st_* functions
-- ============================================================
-- select table_name from information_schema.tables
--  where table_schema='public' and table_name like 'st\_%' order by 1;
-- select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
--  where n.nspname='public' and proname like 'st\_%' order by 1;
