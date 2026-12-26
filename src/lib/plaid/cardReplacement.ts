/**
 * Keeps an account going when its card is replaced (lost, stolen, expired).
 *
 * A transaction is filed by its Plaid account id. When a bank reissues a card, Plaid may
 * drop the old account id and list the same account under a new one, so the new card's
 * transactions no longer match any card of ours. The fix is to point the existing card row
 * at the new id. Three things need care when that happens:
 *   • the new account's transactions were skipped until now, because it had no card: the
 *     caller re-reads the item's full history once (`full` below)
 *   • the bank may send the old history again under the new id: it must not be saved twice
 *   • Plaid may retire the old id's transactions: that must not erase the history
 *
 * No runtime imports, so it can be unit tested directly (scripts/card-replacement.test.mjs).
 */
import type { PlaidTxLike, SyncChanges } from "./applySyncChanges";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any;

export type LiveAccount = {
  account_id: string;
  name: string;
  official_name?: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
};

export type ReplaceableCard = {
  id: string;
  plaid_account_id: string | null;
  account_name: string;
  last_four: string | null;
  account_type: string;
  /** Undefined until migration_card_replacement.sql has been run. */
  plaid_previous_account_ids?: string[] | null;
  plaid_replaced_at?: string | null;
};

export type FetchedChanges = {
  added: PlaidTxLike[];
  modified: PlaidTxLike[];
  removed: { transaction_id: string; account_id?: string }[];
};

const PAGE = 1000; // PostgREST's default row cap
const LOOKUP_CHUNK = 100;
const SWITCH_MARGIN_MS = 15 * 60_000; // Longer than a switch takes

/** Whether the database has the columns needed to record a replacement. */
export function canRecordReplacement(card: ReplaceableCard): boolean {
  return card.plaid_previous_account_ids !== undefined;
}

export function isCreditCard(card: { account_type: string }): boolean {
  return card.account_type === "credit card" || card.account_type === "credit";
}

function normalize(text: string | null | undefined): string {
  return (text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Some banks put the card number in the name ("Rewards Card 8203"), which changes with it.
function nameKey(name: string | null | undefined, mask: string | null): string {
  const key = normalize(name);
  return mask ? key.replace(new RegExp(`\\b[x]*${normalize(mask)}\\b`, "g"), "").trim() : key;
}

/** Live credit accounts that none of our cards stand for, now or before a replacement. */
export function unlinkedCreditAccounts(
  cards: Pick<ReplaceableCard, "plaid_account_id" | "plaid_previous_account_ids">[],
  live: LiveAccount[]
): LiveAccount[] {
  const known = new Set(
    cards.flatMap((c) => [c.plaid_account_id, ...(c.plaid_previous_account_ids ?? [])])
  );
  return live.filter((a) => a.type === "credit" && !known.has(a.account_id));
}

/**
 * Finds cards whose account id is gone from the bank login while a new credit account with
 * the same name (or the same last four digits) has appeared. Card id -> its new account.
 *
 * Only unambiguous one-to-one matches count. An unlinked account can also be one the user
 * removed from the app or a second card they opened, so a guess could merge two accounts;
 * those cases are left to the user (the "Card replaced?" option on the account page).
 */
export function findReplacements(
  cards: ReplaceableCard[],
  live: LiveAccount[]
): Map<string, LiveAccount> {
  const liveIds = new Set(live.map((a) => a.account_id));
  const missing = cards.filter(
    (c) => c.plaid_account_id && isCreditCard(c) && !liveIds.has(c.plaid_account_id)
  );
  const fresh = unlinkedCreditAccounts(cards, live);

  const isMatch = (card: ReplaceableCard, account: LiveAccount) => {
    if (card.last_four && card.last_four === account.mask) return true;
    const key = nameKey(card.account_name, card.last_four);
    return (
      !!key &&
      [account.name, account.official_name].some((n) => nameKey(n, account.mask) === key)
    );
  };

  const found = new Map<string, LiveAccount>();
  for (const card of missing) {
    const matches = fresh.filter((a) => isMatch(card, a));
    if (matches.length !== 1) continue;
    if (missing.filter((c) => isMatch(c, matches[0])).length !== 1) continue;
    found.set(card.id, matches[0]);
  }
  return found;
}

/**
 * Turns what Plaid returned for one item into the changes to apply.
 *
 * `incremental` is everything since the stored cursor. `full` is the item's complete history,
 * fetched only in the run that replaces a card.
 */
export async function reconcileChanges(
  supabase: AnySupabase,
  {
    coupleId,
    cards,
    replacements,
    liveAccountIds,
    incremental,
    full,
  }: {
    coupleId: string;
    /** Every card we hold for this item. */
    cards: ReplaceableCard[];
    replacements: ReadonlyMap<string, LiveAccount>;
    /** Null when the account list couldn't be read. */
    liveAccountIds: ReadonlySet<string> | null;
    incremental: FetchedChanges;
    full: FetchedChanges | null;
  }
): Promise<SyncChanges> {
  // Only the new accounts' history is needed. Everything else in `full` is already saved, and
  // applying it again would reset the category of every transaction the user hasn't marked.
  const newAccountIds = new Set([...replacements.values()].map((a) => a.account_id));
  const isNew = (t: PlaidTxLike) => newAccountIds.has(t.account_id);
  let added = [...incremental.added, ...(full?.added ?? []).filter(isNew)];
  let modified = [...incremental.modified, ...(full?.modified ?? []).filter(isNew)];

  // ── Retired accounts keep their history ─────────────────────────────────────
  const retired = new Set<string>();
  for (const card of cards) {
    for (const id of card.plaid_previous_account_ids ?? []) retired.add(id);
    const id = card.plaid_account_id;
    if (!id || !isCreditCard(card)) continue;
    if (replacements.has(card.id) || (liveAccountIds && !liveAccountIds.has(id))) retired.add(id);
  }
  const isRetired = (r: { account_id?: string }) => !!r.account_id && retired.has(r.account_id);
  const removed = new Set(
    incremental.removed.filter((r) => !isRetired(r)).map((r) => r.transaction_id)
  );
  // A pending charge that went away is still just a pending charge that went away.
  const fromRetired = incremental.removed.filter(isRetired).map((r) => r.transaction_id);
  for (let i = 0; i < fromRetired.length; i += LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from("transactions")
      .select("plaid_transaction_id")
      .eq("couple_id", coupleId)
      .eq("is_pending", true)
      .in("plaid_transaction_id", fromRetired.slice(i, i + LOOKUP_CHUNK));
    if (error) throw error;
    for (const row of data ?? []) removed.add(row.plaid_transaction_id);
  }

  for (const card of cards) {
    const replacement = replacements.get(card.id);
    const accountId = replacement?.account_id ?? card.plaid_account_id;
    const replacedAt = replacement ? null : card.plaid_replaced_at;
    if (!replacement && !replacedAt) continue; // never replaced

    // ── Pending charges on the old id settle under the new one ────────────────
    if (replacement && full && full.added.length > 0) {
      const current = new Set([...full.added, ...full.modified].map((t) => t.transaction_id));
      const pending = await readRows(supabase, coupleId, card.id, (q) => q.eq("is_pending", true));
      for (const row of pending) {
        if (!current.has(row.plaid_transaction_id)) removed.add(row.plaid_transaction_id);
      }
    }

    // ── History sent again under the new id ───────────────────────────────────
    // Point each repeat at the row we already have; applySyncChanges then updates that row
    // in place, so its category, splits and note stay.
    const repeatedUntil = replacedAt ? replacedAt.slice(0, 10) : null;
    const candidates = added.filter(
      (t) => t.account_id === accountId && !t.pending && (!repeatedUntil || t.date <= repeatedUntil)
    );
    if (candidates.length === 0) continue;

    const dates = candidates.map((t) => t.date).sort();
    const ownIds = new Set(candidates.map((t) => t.transaction_id));
    const rows = await readRows(supabase, coupleId, card.id, (q) => {
      const ranged = q.eq("is_pending", false).gte("date", dates[0]).lte("date", dates[dates.length - 1]);
      if (!replacedAt) return ranged;
      // Rows the switch updated are already matched; a look-alike of one is a separate charge.
      const beforeSwitch = new Date(Date.parse(replacedAt) - SWITCH_MARGIN_MS).toISOString();
      return ranged.lt("created_at", beforeSwitch).lt("updated_at", beforeSwitch);
    });
    const repeatOf = matchRepeats(
      [...new Map(candidates.map((t) => [t.transaction_id, t])).values()],
      rows.filter((r) => r.plaid_transaction_id && !ownIds.has(r.plaid_transaction_id))
    );
    // The old id's copy may be in the same download; only the new one is kept.
    const superseded = new Set(repeatOf.values());
    const link = (txs: PlaidTxLike[]) =>
      txs
        .filter((t) => !superseded.has(t.transaction_id))
        .map((t) => {
          const held = repeatOf.get(t.transaction_id);
          return held ? { ...t, pending_transaction_id: held, keep_category: true } : t;
        });
    added = link(added);
    modified = link(modified);
  }

  return { added, modified, removed: [...removed].map((transaction_id) => ({ transaction_id })) };
}

/**
 * Pairs re-sent charges with the rows we already hold, one to one: new transaction id -> the
 * id we hold. Date and amount must be equal. The merchant name often is not (a bank can send
 * "Corner Bakery" first and "Corner Bakery Cooperative" later), so the closest names pair up first.
 */
export function matchRepeats(txs: PlaidTxLike[], held: HeldRow[]): Map<string, string> {
  const repeatOf = new Map<string, string>();
  const open = new Map<string, HeldRow[]>();
  const keyOf = (date: string, amount: number) => `${date}|${Math.round(amount * 100)}`;
  for (const row of held) {
    const key = keyOf(row.date, Number(row.amount));
    open.set(key, [...(open.get(key) ?? []), row]);
  }

  const pairUp = (isSame: (a: string, b: string) => boolean) => {
    for (const tx of txs) {
      if (repeatOf.has(tx.transaction_id)) continue;
      const rows = open.get(keyOf(tx.date, tx.amount)) ?? [];
      const name = normalize(tx.merchant_name ?? tx.name);
      const i = rows.findIndex((r) => isSame(name, normalize(r.merchant_name)));
      if (i >= 0) repeatOf.set(tx.transaction_id, rows.splice(i, 1)[0].plaid_transaction_id);
    }
  };
  pairUp((a, b) => a === b);
  pairUp((a, b) => {
    const words = new Set(a.split(" "));
    return b !== "" && b.split(" ").some((word) => words.has(word));
  });
  // Unrelated names only count when the bank clearly did send the old history again;
  // otherwise this could be a different purchase that happens to cost the same.
  if (held.length > 0 && repeatOf.size >= held.length / 2) pairUp(() => true);
  return repeatOf;
}

type HeldRow = {
  plaid_transaction_id: string;
  date: string;
  amount: number | string;
  merchant_name: string | null;
};

async function readRows(
  supabase: AnySupabase,
  coupleId: string,
  cardId: string,
  narrow: (query: AnySupabase) => AnySupabase
): Promise<HeldRow[]> {
  const rows: HeldRow[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await narrow(
      supabase
        .from("transactions")
        .select("plaid_transaction_id, date, amount, merchant_name")
        .eq("couple_id", coupleId)
        .eq("card_id", cardId)
    )
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as HeldRow[]));
    if ((data ?? []).length < PAGE) return rows;
  }
}
