-- ─── Keep bank access tokens where only the server can read them ───────────
-- The token that lets the app read a bank login used to be a column on public.cards, which
-- every member of the household can read through the API. This moves the tokens to a table of
-- their own that signed-in users have no access to at all; only the app's server
-- (the service-role key) does.
--
-- Because the server now finds a token through cards.plaid_item_id, users also lose the ability
-- to write that column: from here on a signed-in user can change only an account's name and
-- whether it is private. Linking, syncing and card replacement all go through the server.
--
-- RUN THIS ONLY AFTER the app version that knows about plaid_tokens is live. An older version
-- stops syncing once the column is gone (no data is lost, and updating the app fixes it).
--
-- Runs as one transaction: if anything fails, nothing changes. Safe to re-run.

BEGIN;

CREATE TABLE IF NOT EXISTS public.plaid_tokens (
  plaid_item_id text PRIMARY KEY,
  access_token  text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Row-level security with no policies, and no privileges: either alone would keep users out.
ALTER TABLE public.plaid_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.plaid_tokens FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.plaid_tokens TO service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'cards' AND column_name = 'plaid_access_token'
  ) THEN
    INSERT INTO public.plaid_tokens (plaid_item_id, access_token)
    SELECT DISTINCT ON (plaid_item_id) plaid_item_id, plaid_access_token
    FROM public.cards
    WHERE plaid_item_id IS NOT NULL AND plaid_access_token IS NOT NULL
    ORDER BY plaid_item_id, created_at DESC
    ON CONFLICT (plaid_item_id) DO NOTHING;

    -- Never drop a token that didn't make it across.
    IF EXISTS (
      SELECT 1 FROM public.cards c
      WHERE c.plaid_access_token IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.plaid_tokens t WHERE t.plaid_item_id = c.plaid_item_id
        )
    ) THEN
      RAISE EXCEPTION 'Some bank tokens could not be moved. Nothing was changed.';
    END IF;

    ALTER TABLE public.cards DROP COLUMN plaid_access_token;
  END IF;
END
$$;

REVOKE INSERT, UPDATE ON public.cards FROM PUBLIC, anon, authenticated;
GRANT UPDATE (account_name, is_private) ON public.cards TO authenticated;

-- Used by every sync, but missing from the earlier scripts. Does nothing if it already exists.
ALTER TABLE public.cards ADD COLUMN IF NOT EXISTS plaid_sync_cursor text;

COMMIT;

-- Make the API pick the changes up straight away.
NOTIFY pgrst, 'reload schema';

-- Shows the result: how many bank logins were moved, and that users can't read them.
SELECT
  (SELECT count(*) FROM public.plaid_tokens) AS bank_logins,
  (SELECT count(DISTINCT plaid_item_id) FROM public.cards) AS bank_logins_expected,
  has_table_privilege('authenticated', 'public.plaid_tokens', 'SELECT') AS users_can_read_tokens;
