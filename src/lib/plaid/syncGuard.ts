/**
 * A last check before a sync changes anything.
 *
 * Banks and Plaid sometimes retire a stretch of history, or send it again under new ids.
 * Applied blindly, that deletes settled charges along with their categories and splits, or saves
 * them twice. A normal sync hardly ever does either, so when many charges are affected the sync
 * stops with nothing changed and the user decides.
 *
 * Unit tested in scripts/sync-guard.test.mjs.
 */
import { fetchAllRows } from "../spending";
import type { SyncChanges } from "./applySyncChanges";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any;

/** This many settled charges removed, or repeated, in one sync is not routine. */
export const UNUSUAL_COUNT = 20;
const LOOKUP_CHUNK = 100;

type HeldRow = { plaid_transaction_id: string; date: string; amount: number | string };

/** How many saved, settled charges these changes would delete, and how many they would repeat. */
export async function findUnusualChanges(
  supabase: AnySupabase,
  { coupleId, accountToCard }: { coupleId: string; accountToCard: ReadonlyMap<string, string> },
  changes: SyncChanges
): Promise<{ deleted: number; repeated: number } | null> {
  const incoming = [
    ...new Map([...changes.added, ...changes.modified].map((t) => [t.transaction_id, t])).values(),
  ].filter((t) => accountToCard.has(t.account_id));
  const incomingIds = new Set(incoming.map((t) => t.transaction_id));
  // Rows an incoming charge takes over are updated in place: neither deleted nor repeated.
  const takenOver = new Set(incoming.map((t) => t.pending_transaction_id).filter(Boolean));
  const removedIds = new Set(changes.removed.map((r) => r.transaction_id));

  let deleted = 0;
  const doomed = [...removedIds].filter((id) => !takenOver.has(id));
  if (doomed.length >= UNUSUAL_COUNT) {
    for (let i = 0; i < doomed.length; i += LOOKUP_CHUNK) {
      const { data, error } = await supabase
        .from("transactions")
        .select("id")
        .eq("couple_id", coupleId)
        .eq("is_pending", false)
        .in("plaid_transaction_id", doomed.slice(i, i + LOOKUP_CHUNK));
      if (error) throw error;
      deleted += (data ?? []).length;
    }
  }

  let repeated = 0;
  const fresh = incoming.filter((t) => !t.pending && !t.pending_transaction_id);
  if (fresh.length >= UNUSUAL_COUNT) {
    for (const cardId of new Set(accountToCard.values())) {
      const ours = fresh.filter((t) => accountToCard.get(t.account_id) === cardId);
      if (ours.length === 0) continue;
      const dates = ours.map((t) => t.date).sort();
      const held = await fetchAllRows<HeldRow>(() =>
        supabase
          .from("transactions")
          .select("plaid_transaction_id, date, amount")
          .eq("couple_id", coupleId)
          .eq("card_id", cardId)
          .eq("is_pending", false)
          .gte("date", dates[0])
          .lte("date", dates[dates.length - 1])
      );
      const heldIds = new Set(held.map((r) => r.plaid_transaction_id));
      const key = (date: string, amount: number) => `${date}|${Math.round(amount * 100)}`;
      const lookalikes = new Map<string, number>();
      for (const r of held) {
        const id = r.plaid_transaction_id;
        if (incomingIds.has(id) || takenOver.has(id) || removedIds.has(id)) continue;
        const k = key(r.date, Number(r.amount));
        lookalikes.set(k, (lookalikes.get(k) ?? 0) + 1);
      }
      for (const t of ours) {
        if (heldIds.has(t.transaction_id)) continue; // an update of a row we have
        const k = key(t.date, t.amount);
        const left = lookalikes.get(k) ?? 0;
        if (left === 0) continue;
        lookalikes.set(k, left - 1);
        repeated++;
      }
    }
  }

  return deleted >= UNUSUAL_COUNT || repeated >= UNUSUAL_COUNT ? { deleted, repeated } : null;
}
