-- One-time repair: removes the second copies of old charges saved by the card switch.
-- Keeps every original (category, splits, note) and deletes only its copy. Both are saved in
-- the "repair" schema first. Everything happens in one step: if anything is off, nothing changes.
do $$
declare
  p record;
  n_pairs int;
begin
  create schema if not exists repair;
  if to_regclass('repair.backup_transactions') is not null then
    raise exception 'This repair has already been run. Nothing was changed.';
  end if;

  create table repair.fixed_pairs (old_id uuid primary key, new_id uuid unique not null);
  alter table repair.fixed_pairs enable row level security;

  -- An original that the switch recognised was updated by it, so it has no second copy: a
  -- look-alike is a real separate charge. Only originals untouched since before the switch count.
  for p in
    select o.id as old_id, n.id as new_id
    from public.cards c
    join public.transactions o on o.card_id = c.id
      and o.created_at < c.plaid_replaced_at - interval '15 minutes'
      and o.updated_at < c.plaid_replaced_at - interval '15 minutes'
    join public.transactions n on n.card_id = c.id
      and n.created_at >= c.plaid_replaced_at - interval '15 minutes'
      and n.date <= c.plaid_replaced_at::date
      and n.amount = o.amount and n.date = o.date
    where c.plaid_replaced_at is not null and not o.is_pending and not n.is_pending
      and not exists (select 1 from public.transaction_splits s where s.transaction_id = n.id)
    order by (lower(n.merchant_name) is not distinct from lower(o.merchant_name)) desc,
      (regexp_split_to_array(lower(coalesce(n.merchant_name, '')), '[^a-z0-9]+')
        && array_remove(regexp_split_to_array(lower(coalesce(o.merchant_name, '')), '[^a-z0-9]+'), '')) desc,
      o.date, o.id, n.id
  loop
    insert into repair.fixed_pairs values (p.old_id, p.new_id) on conflict do nothing;
  end loop;

  select count(*) into n_pairs from repair.fixed_pairs;
  if n_pairs = 0 or n_pairs > 323 then
    raise exception 'Expected 1 to 323 pairs but found %. Nothing was changed.', n_pairs;
  end if;

  create table repair.backup_transactions as
    select t.* from public.transactions t
    where t.id in (select old_id from repair.fixed_pairs union select new_id from repair.fixed_pairs);
  alter table repair.backup_transactions enable row level security;

  delete from public.transactions where id in (select new_id from repair.fixed_pairs);

  -- The original takes over the bank's current id, so later updates reach it. If you had
  -- already re-categorized the copy, that newer choice wins (unless the original is split).
  update public.transactions o
  set plaid_transaction_id = n.plaid_transaction_id,
      note = coalesce(o.note, n.note),
      category_id = case when x.newer then n.category_id else o.category_id end,
      is_transfer = case when x.newer then n.is_transfer else o.is_transfer end,
      category_manually_set = o.category_manually_set or x.newer
  from repair.fixed_pairs f
  join repair.backup_transactions n on n.id = f.new_id
  cross join lateral (
    select n.category_manually_set and not exists (
      select 1 from public.transaction_splits s where s.transaction_id = f.old_id) as newer
  ) x
  where o.id = f.old_id;
end $$;

-- What was done, and what was left alone for you to look at.
with pairs as (
  select o.date, o.amount, o.merchant_name as o_name, n.merchant_name as n_name,
    o.category_manually_set as o_set,
    regexp_split_to_array(lower(coalesce(n.merchant_name, '')), '[^a-z0-9]+')
      && array_remove(regexp_split_to_array(lower(coalesce(o.merchant_name, '')), '[^a-z0-9]+'), '') as alike
  from repair.fixed_pairs f
  join repair.backup_transactions o on o.id = f.old_id
  join repair.backup_transactions n on n.id = f.new_id
), left_alone as (
  select n.date, n.amount, n.merchant_name
  from public.cards c join public.transactions n on n.card_id = c.id
  where c.plaid_replaced_at is not null and not n.is_pending
    and n.created_at >= c.plaid_replaced_at - interval '15 minutes'
    and n.date <= c.plaid_replaced_at::date
)
select '1 duplicates removed' as item, count(*)::text as value from pairs
union all select '2 of your categories back in view', count(*)::text from pairs where o_set
union all select '3 no longer double-counted', coalesce(sum(amount), 0)::text from pairs
union all select '4 removed, names unalike', date || ' ' || amount || ' kept: ' || coalesce(o_name, '-')
  || ' / removed: ' || coalesce(n_name, '-') from pairs where not alike
union all select '5 left alone', date || ' ' || amount || ' ' || coalesce(merchant_name, '-') from left_alone
order by 1, 2;
