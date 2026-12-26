import { createAdminClient } from "@/lib/supabase/admin";
import type { createClient } from "@/lib/supabase/server";
import { syncCouple } from "./syncCouple";

type UserClient = Awaited<ReturnType<typeof createClient>>;

/**
 * Syncs a household's Plaid items on behalf of a signed-in member — the Sync button,
 * pull-to-refresh, and linking a bank.
 *
 * This deliberately runs with the service-role client. A sync has to see every account of
 * a Plaid item to file each transaction under the right card. With the member's own client
 * an account hidden from them can't be matched, and its transactions were saved with no
 * card — which every member of the household can see.
 *
 * What the member may learn is still decided by their own session: we ask the database
 * which cards that session can read, and the sync only touches and reports on items that
 * include one of them (see syncScope.ts).
 *
 * `coupleId` must come from the caller's own profile, never from the request.
 */
export async function syncCoupleForUser(
  userSupabase: UserClient,
  coupleId: string,
  userId: string,
  options: {
    /** The user's own answer to "which account replaced this card?" (see cardReplacement.ts). */
    replacement?: { cardId: string; accountId: string };
    /** Go ahead even if the changes look unusual (see syncGuard.ts). */
    allowUnusual?: boolean;
  } = {}
) {
  // Created first so a missing SUPABASE_SERVICE_ROLE_KEY fails before any work is done.
  const admin = createAdminClient();

  // Private accounts are listed for the whole household, but only their holder may see their
  // transactions — so "visible" here means "this user may see its transactions".
  const { data: cards, error } = await userSupabase
    .from("cards")
    .select("id, is_private, owner_id")
    .eq("couple_id", coupleId);
  // Fail closed: an empty list would otherwise read as "nothing to sync".
  if (error) throw new Error(`Could not read the user's cards: ${error.message}`);

  const visibleCardIds = new Set(
    (cards ?? []).filter((c) => !c.is_private || c.owner_id === userId).map((c) => c.id)
  );
  return syncCouple(admin, coupleId, { ...options, visibleCardIds });
}
