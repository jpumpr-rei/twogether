import { createClient } from "@/lib/supabase/server";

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
  if (!card?.plaid_access_token || !card.plaid_item_id) return null;

  return {
    supabase,
    user,
    coupleId: profile.couple_id,
    card,
    accessToken: card.plaid_access_token,
    itemId: card.plaid_item_id,
  };
}
