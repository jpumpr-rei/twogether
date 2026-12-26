import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { readItemTokens } from "./itemTokens";

/**
 * The signed-in user's own linked card, or null. Only the account holder may reconnect a
 * bank login or change which bank account a card follows; `cardId` comes from the request.
 */
export async function getHeldCard(cardId: unknown) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user || typeof cardId !== "string") return null;

  const { data: profile } = await supabase
    .from("profiles")
    .select("couple_id")
    .eq("id", user.id)
    .single();
  if (!profile?.couple_id) return null;

  const { data: card } = await supabase
    .from("cards")
    .select("*")
    .eq("id", cardId)
    .eq("couple_id", profile.couple_id)
    .eq("owner_id", user.id)
    .maybeSingle();
  if (!card?.plaid_item_id) return null;

  // The card is theirs, so the server may use its bank login for them.
  const tokens = await readItemTokens(createAdminClient(), [card.plaid_item_id]);
  const accessToken = tokens.get(card.plaid_item_id);
  if (!accessToken) return null;

  return {
    supabase,
    user,
    coupleId: profile.couple_id,
    card,
    accessToken,
    itemId: card.plaid_item_id,
  };
}
