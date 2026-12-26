/**
 * Bank access tokens, one per Plaid item (bank login).
 *
 * They live in `plaid_tokens`, which only the service-role client can read. So `admin` must be
 * that client, and callers must first check, with the user's own session, that the user may act
 * on the card or household in question.
 *
 * Until migration_private_bank_tokens.sql has been run, that table doesn't exist and the tokens
 * are still on the cards rows. Every function here works in both cases.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any;

const isMissingTable = (error: { code?: string }) =>
  error.code === "PGRST205" || error.code === "42P01";

/** Item id -> access token. Items without a token are left out. */
export async function readItemTokens(
  admin: AnySupabase,
  itemIds: (string | null)[]
): Promise<Map<string, string>> {
  const ids = [...new Set(itemIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();

  const stored = await admin
    .from("plaid_tokens")
    .select("plaid_item_id, access_token")
    .in("plaid_item_id", ids);
  if (!stored.error) {
    return new Map(
      stored.data.map((r: { plaid_item_id: string; access_token: string }) => [
        r.plaid_item_id,
        r.access_token,
      ])
    );
  }
  if (!isMissingTable(stored.error)) {
    throw new Error(`Could not read bank tokens: ${stored.error.message}`);
  }

  const { data, error } = await admin
    .from("cards")
    .select("plaid_item_id, plaid_access_token")
    .in("plaid_item_id", ids)
    .not("plaid_access_token", "is", null);
  if (error) throw new Error(`Could not read bank tokens: ${error.message}`);
  return new Map(
    data.map((r: { plaid_item_id: string; plaid_access_token: string }) => [
      r.plaid_item_id,
      r.plaid_access_token,
    ])
  );
}

/** Returns false if there is no token table yet: the token then belongs on the cards rows. */
export async function storeItemToken(
  admin: AnySupabase,
  itemId: string,
  accessToken: string
): Promise<boolean> {
  const { error } = await admin
    .from("plaid_tokens")
    .upsert({ plaid_item_id: itemId, access_token: accessToken });
  if (!error) return true;
  if (isMissingTable(error)) return false;
  throw new Error(`Could not store the bank token: ${error.message}`);
}

export async function deleteItemToken(admin: AnySupabase, itemId: string): Promise<void> {
  const { error } = await admin.from("plaid_tokens").delete().eq("plaid_item_id", itemId);
  if (error && !isMissingTable(error)) {
    throw new Error(`Could not delete the bank token: ${error.message}`);
  }
}
