-- ─── Follow an account when its card is replaced ───────────────────────────
-- When a bank reissues a lost card, Plaid can give the same account a new account id. The
-- sync then points the existing card row at the new id, so its name, privacy setting and
-- history all stay. These columns remember what it replaced:
--   • plaid_previous_account_ids — late charges on the old number still belong to this card
--   • plaid_replaced_at          — lets the sync recognise history the bank sends a second
--                                  time under the new id, instead of saving it twice
--
-- Until this is run, syncing works as before but replaced cards are not followed.
-- Safe to re-run.
ALTER TABLE public.cards
  ADD COLUMN IF NOT EXISTS plaid_previous_account_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS plaid_replaced_at timestamptz;

-- Make the API pick the new columns up straight away.
NOTIFY pgrst, 'reload schema';
