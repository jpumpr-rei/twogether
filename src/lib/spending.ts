/**
 * The one definition of "spending" behind every total in the app.
 *
 * No runtime imports, so it can be unit tested directly (scripts/spending.test.mjs).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuery = any;

const PAGE_SIZE = 1000;

/**
 * Reads every row of a query. PostgREST silently stops at 1000 rows, so a plain request for a
 * long period leaves transactions out of its totals. `makeQuery` must build a fresh query each
 * time, without its own order or limit. Throws on failure: a wrong total is worse than none.
 */
export async function fetchAllRows<T>(makeQuery: () => AnyQuery): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await makeQuery().order("id").range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Could not read all rows: ${error.message}`);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

/** The transaction columns toSpendPoints needs. */
export const SPEND_COLUMNS =
  "date, amount, category_id, is_transfer, splits:transaction_splits(category_id, amount)";

export type SpendTx = {
  date: string;
  amount: number;
  category_id: string | null;
  is_transfer: boolean;
  splits: { category_id: string | null; amount: number }[] | null;
};

/** An amount attributed to one category: a whole transaction, or one portion of a split. */
export type SpendPoint = { date: string; amount: number; category_id: string | null };

/** Portions are stored as positive amounts; a split refund keeps the refund's sign. */
export function splitPortion(txAmount: number, portion: number): number {
  return txAmount < 0 ? -Math.abs(portion) : Math.abs(portion);
}

export function toSpendPoints(txs: SpendTx[]): SpendPoint[] {
  return txs.flatMap((tx): SpendPoint[] => {
    if (tx.splits?.length) {
      return tx.splits.map((s) => ({
        date: tx.date,
        amount: splitPortion(tx.amount, s.amount),
        category_id: s.category_id,
      }));
    }
    // Card payments and transfers between the couple's own accounts aren't spending.
    if (tx.is_transfer && !tx.category_id) return [];
    return [{ date: tx.date, amount: tx.amount, category_id: tx.category_id }];
  });
}

/** Net spending per category. Uncategorized amounts belong to no budget and are left out. */
export function spendByCategory(points: SpendPoint[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const p of points) {
    if (p.category_id) totals[p.category_id] = (totals[p.category_id] ?? 0) + p.amount;
  }
  return totals;
}

export function totalCategorized(points: SpendPoint[]): number {
  return Object.values(spendByCategory(points)).reduce((sum, v) => sum + v, 0);
}
