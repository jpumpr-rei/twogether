-- Puts everything back to how it was before repair_duplicate_card_history.sql.
-- Changes made to the repaired transactions after the repair are lost.
do $$
begin
  update public.transactions t
  set plaid_transaction_id = b.plaid_transaction_id, note = b.note, category_id = b.category_id,
      is_transfer = b.is_transfer, category_manually_set = b.category_manually_set
  from repair.backup_transactions b join repair.fixed_pairs f on f.old_id = b.id
  where t.id = b.id;
  insert into public.transactions
    select b.* from repair.backup_transactions b join repair.fixed_pairs f on f.new_id = b.id;
  drop table repair.backup_transactions;
  drop table repair.fixed_pairs;
end $$;
