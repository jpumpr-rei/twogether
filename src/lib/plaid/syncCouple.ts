/**
 * Core per-couple sync logic — shared between the user-triggered route
 * and the background cron route.
 *
 * Uses Plaid's transactionsSync (cursor-based) instead of transactionsGet
 * so each run only fetches the delta since the last sync, not the full 90-day
 * window. The cursor is persisted on every card row for that Plaid item.
 * First sync (no cursor) fetches ~24 months of history; subsequent syncs
 * are incremental.
 *
 * All pages for an item are collected first and applied together
 * (see applySyncChanges) so a pending transaction and the settled transaction
 * that replaces it are always handled in the same pass, even if Plaid paginates
 * them apart.
 *
 * `supabase` must be a client that can see EVERY card in the couple — the service-role
 * client. A client limited by row-level security can't see accounts hidden from its user,
 * so it can't match their transactions to a card (see syncScope.ts). User-triggered syncs
 * therefore go through syncCoupleForUser (syncForUser.ts), which passes the cards the user
 * may see as `visibleCardIds` so the sync stays within what they could already see.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any;

import { plaidClient } from "./client";
import { bestCategory } from "./categorize";
import { applySyncChanges, type PlaidTxLike } from "./applySyncChanges";
import { readItemTokens } from "./itemTokens";
import { findUnusualChanges } from "./syncGuard";
import { SyncPaused, SyncProblem } from "./syncProblem";
import { planItems, countReportable } from "./syncScope";
import {
  canRecordReplacement,
  findReplacements,
  reconcileChanges,
  type FetchedChanges,
  type LiveAccount,
} from "./cardReplacement";

/** Everything that changed on an item since `cursor` (its full history without one). */
async function fetchChanges(accessToken: string, cursor: string | null) {
  const changes: FetchedChanges = { added: [], modified: [], removed: [] };
  let nextCursor = cursor ?? undefined;
  let hasMore = true;
  while (hasMore) {
    const { data } = await plaidClient.transactionsSync({
      access_token: accessToken,
      ...(nextCursor ? { cursor: nextCursor } : {}),
      count: 500,
    });
    changes.added.push(...data.added);
    changes.modified.push(...data.modified);
    changes.removed.push(...data.removed);
    nextCursor = data.next_cursor;
    hasMore = data.has_more;
  }
  return { changes, nextCursor };
}

/** The accounts the bank currently lists, or null if they can't be read right now. */
async function fetchLiveAccounts(accessToken: string): Promise<LiveAccount[] | null> {
  try {
    return (await plaidClient.accountsGet({ access_token: accessToken })).data.accounts;
  } catch {
    return null; // The transaction sync reports connection problems; this check is extra.
  }
}

export async function syncCouple(
  supabase: AnySupabase,
  coupleId: string,
  options: {
    /**
     * Set for a user-triggered sync: only items that include one of these cards are
     * synced, and only these cards' activity is counted. Leave unset (cron) to sync
     * everything in the couple.
     */
    visibleCardIds?: ReadonlySet<string>;
    /** The user's own answer to "which account replaced this card?". */
    replacement?: { cardId: string; accountId: string };
    /** The user has seen that these changes are unusual and wants them anyway (syncGuard.ts). */
    allowUnusual?: boolean;
  } = {}
): Promise<{ synced: number; errors: string[]; paused: boolean }> {
  const { data: cardRows, error: cardsError } = await supabase
    .from("cards")
    // "*" rather than a column list, so syncing still works before
    // migration_card_replacement.sql has added its columns.
    .select("*")
    .eq("couple_id", coupleId)
    .not("plaid_item_id", "is", null);
  // Otherwise a failed read would look like a household with nothing to sync.
  if (cardsError) throw new Error(`Could not read cards: ${cardsError.message}`);
  if (!cardRows.length) return { synced: 0, errors: [], paused: false };

  const tokens = await readItemTokens(
    supabase,
    cardRows.map((c: { plaid_item_id: string }) => c.plaid_item_id)
  );
  const cards = cardRows.map((c: { plaid_item_id: string }) => ({
    ...c,
    plaid_access_token: tokens.get(c.plaid_item_id) ?? null,
  }));

  // Group cards by Plaid item and, for a user-triggered sync, drop the items none of
  // whose accounts the user can see.
  const itemMap = planItems(cards, options.visibleCardIds);
  if (itemMap.size === 0) return { synced: 0, errors: [], paused: false };

  // This couple's categories only. The service-role client isn't limited by row-level
  // security, so without the filter other couples' custom categories would match too.
  const { data: categories, error: categoriesError } = await supabase
    .from("categories")
    .select("id, name")
    .or(`is_default.eq.true,couple_id.eq.${coupleId}`);
  // Without them, every new transaction would be saved uncategorized.
  if (categoriesError) throw new Error(`Could not read categories: ${categoriesError.message}`);
  const categoryMap = new Map<string, string>();
  for (const cat of categories) {
    categoryMap.set((cat.name as string).toLowerCase(), cat.id as string);
  }

  const categorize = (tx: PlaidTxLike) =>
    bestCategory(
      {
        merchant_name: tx.merchant_name ?? tx.name,
        personal_finance_category: tx.personal_finance_category,
      },
      categoryMap
    );

  let totalSynced = 0;
  const errors: string[] = [];
  let paused = false;

  for (const [itemId, { accessToken, accountToCard, cursor }] of itemMap) {
    try {
      const itemCards = cards.filter((c: { plaid_item_id: string }) => c.plaid_item_id === itemId);
      const live = await fetchLiveAccounts(accessToken);

      // Has the bank replaced one of these cards? (see cardReplacement.ts)
      const replacements =
        live && itemCards.every(canRecordReplacement)
          ? findReplacements(itemCards, live)
          : new Map<string, LiveAccount>();
      const chosen = options.replacement;
      const chosenAccount = live?.find((a) => a.account_id === chosen?.accountId);
      if (
        chosen &&
        chosenAccount &&
        itemCards.some((c: { id: string }) => c.id === chosen.cardId) &&
        itemCards.every(canRecordReplacement)
      ) {
        // The user's answer wins over a guess that used the same account.
        for (const [cardId, account] of replacements) {
          if (account.account_id === chosen.accountId) replacements.delete(cardId);
        }
        replacements.set(chosen.cardId, chosenAccount);
      }

      const incremental = await fetchChanges(accessToken, cursor);
      // The new account's earlier transactions were already downloaded, and skipped because it
      // had no card, so on a replacement read the whole history once more to save them.
      const full = replacements.size > 0 && cursor ? await fetchChanges(accessToken, null) : null;
      const nextCursor = (full ?? incremental).nextCursor;

      const changes = await reconcileChanges(supabase, {
        coupleId,
        cards: itemCards,
        replacements,
        liveAccountIds: live && new Set(live.map((a) => a.account_id)),
        incremental: incremental.changes,
        full: full?.changes ?? null,
      });

      // The old ids stay in the map: their history belongs to the same card.
      for (const [cardId, account] of replacements) accountToCard.set(account.account_id, cardId);

      const unusual = options.allowUnusual
        ? null
        : await findUnusualChanges(supabase, { coupleId, accountToCard }, changes);
      if (unusual) {
        console.error(`Sync paused for item ${itemId}:`, unusual);
        throw new SyncPaused(
          "Sync paused: your bank sent changes that would delete or repeat many saved charges. Nothing was changed."
        );
      }

      await applySyncChanges(supabase, { coupleId, accountToCard, categorize }, changes);

      // Saved only once the transactions are in, so a failed run is simply repeated.
      for (const card of itemCards) {
        const account = replacements.get(card.id);
        const mask = (account ?? live?.find((a) => a.account_id === card.plaid_account_id))?.mask;
        const update = {
          // The number can also change while Plaid keeps the account id.
          ...(mask && mask !== card.last_four ? { last_four: mask } : {}),
          ...(account
            ? {
                plaid_account_id: account.account_id,
                plaid_previous_account_ids: [
                  ...card.plaid_previous_account_ids,
                  card.plaid_account_id,
                ].filter((id) => id && id !== account.account_id),
                plaid_replaced_at: new Date().toISOString(),
              }
            : {}),
        };
        if (Object.keys(update).length === 0) continue;
        const { error } = await supabase
          .from("cards")
          .update(update)
          .eq("id", card.id)
          .eq("couple_id", coupleId);
        if (error) throw error;
      }

      // Write the cursor to every card row for this item so the next sync
      // resumes from the right position regardless of which card is read first.
      const { error: cursorError } = await supabase
        .from("cards")
        .update({ plaid_sync_cursor: nextCursor })
        .eq("couple_id", coupleId)
        .eq("plaid_item_id", itemId);
      // Everything is saved; the next sync just reads the same changes again.
      if (cursorError) console.error(`Could not save the sync position of ${itemId}:`, cursorError);

      totalSynced += countReportable(
        [...changes.added, ...changes.modified],
        accountToCard,
        options.visibleCardIds
      );
    } catch (err) {
      console.error(`Sync failed for item ${itemId}:`, err);
      // Extract the human-readable message from a Plaid API error if present.
      // Plaid errors arrive as Axios response errors with a structured body.
      type PlaidErrBody = { display_message?: string; error_message?: string; error_code?: string };
      const body = (err as { response?: { data?: PlaidErrBody } })?.response?.data;
      if (err instanceof SyncPaused) paused = true;
      const message =
        (err instanceof SyncProblem ? err.message : null) ||
        body?.display_message ||
        body?.error_message ||
        (body?.error_code ? `Plaid error: ${body.error_code}` : null) ||
        "Sync failed — check your connection";
      errors.push(message);
    }
  }

  // "Last synced" stays old while something is failing, so a problem in the nightly sync shows.
  if (errors.length === 0) {
    const { error } = await supabase
      .from("couples")
      .update({ last_synced_at: new Date().toISOString() })
      .eq("id", coupleId);
    if (error) console.error("Could not save the last sync time:", error);
  }

  return { synced: totalSynced, errors, paused };
}
