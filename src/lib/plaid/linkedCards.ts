/**
 * Adding and removing the cards rows of a bank login. Plaid itself is called by the routes.
 * `admin` is the service-role client (see itemTokens.ts).
 */
import { storeItemToken } from "./itemTokens";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any;

export type LinkedAccount = {
  id: string;
  name: string;
  type: string;
  subtype: string | null;
  mask: string | null;
};

/**
 * Saves a newly linked bank login and its accounts, all or nothing.
 *
 * The account ids come from the browser and `admin` isn't limited by row-level security, so an id
 * that already belongs to somebody else's card is refused rather than taken over.
 */
export async function saveLinkedCards(
  admin: AnySupabase,
  {
    coupleId,
    ownerId,
    itemId,
    accessToken,
    institutionName,
    accounts,
  }: {
    coupleId: string;
    ownerId: string;
    itemId: string;
    accessToken: string;
    institutionName: string;
    accounts: LinkedAccount[];
  }
): Promise<void> {
  const { data: existing, error: readError } = await admin
    .from("cards")
    .select("couple_id, owner_id")
    .in("plaid_account_id", accounts.map((a) => a.id));
  if (readError) throw new Error(`Could not check for existing accounts: ${readError.message}`);
  if (
    existing.some(
      (c: { couple_id: string; owner_id: string }) =>
        c.couple_id !== coupleId || c.owner_id !== ownerId
    )
  ) {
    throw new Error("An account is already linked by someone else");
  }

  const inOwnTable = await storeItemToken(admin, itemId, accessToken);
  const { error } = await admin.from("cards").upsert(
    accounts.map((account) => ({
      couple_id: coupleId,
      owner_id: ownerId,
      plaid_item_id: itemId,
      plaid_account_id: account.id,
      ...(inOwnTable ? {} : { plaid_access_token: accessToken }),
      institution_name: institutionName,
      account_name: account.name,
      last_four: account.mask ?? null,
      account_type: account.subtype ?? account.type,
      is_active: true,
    })),
    { onConflict: "plaid_account_id" }
  );
  if (error) throw new Error(`Could not save the accounts: ${error.message}`);
}

/**
 * Deletes a card and its transactions with the user's own client, so row-level security decides
 * whether they may. Returns the item id if no other card uses that bank login any more.
 */
export async function deleteCard(
  supabase: AnySupabase,
  admin: AnySupabase,
  card: { id: string; plaid_item_id: string | null }
): Promise<{ unusedItemId: string | null }> {
  const { error: txError } = await supabase.from("transactions").delete().eq("card_id", card.id);
  if (txError) throw new Error(`Failed to delete transactions: ${txError.message}`);

  const { data: deleted, error: cardError } = await supabase
    .from("cards")
    .delete()
    .eq("id", card.id)
    .select("id");
  if (cardError) throw new Error(`Failed to delete account: ${cardError.message}`);
  if (deleted.length === 0) throw new Error("Only the account holder can remove this account");

  if (!card.plaid_item_id) return { unusedItemId: null };
  const { data: others, error } = await admin
    .from("cards")
    .select("id")
    .eq("plaid_item_id", card.plaid_item_id)
    .limit(1);
  if (error) throw new Error(`Failed to check the bank login: ${error.message}`);
  return { unusedItemId: others.length === 0 ? card.plaid_item_id : null };
}
