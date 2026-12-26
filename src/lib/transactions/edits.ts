/**
 * Saves the user's category and split changes. Each write is ordered so that a failure part-way
 * leaves the previous category and splits in place, and every failure is reported.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any;

export type SplitInput = { category_id: string | null; amount: number };

const CHUNK = 100; // A longer `.in()` list overflows the request URL

/** Applies `patch` to whole transactions, which then no longer have splits. */
export async function updateUnsplit(
  supabase: AnySupabase,
  coupleId: string,
  transactionIds: string[],
  patch: { category_id?: string | null; is_transfer?: boolean }
): Promise<void> {
  for (let i = 0; i < transactionIds.length; i += CHUNK) {
    const ids = transactionIds.slice(i, i + CHUNK);
    const { error } = await supabase
      .from("transactions")
      .update({ ...patch, category_manually_set: true })
      .in("id", ids)
      .eq("couple_id", coupleId);
    if (error) throw new Error(`Could not update transactions: ${error.message}`);

    // Last, because splits take precedence in every total: until they are gone, nothing changed.
    const { error: splitError } = await supabase
      .from("transaction_splits")
      .delete()
      .in("transaction_id", ids);
    if (splitError) throw new Error(`Could not clear splits: ${splitError.message}`);
  }
}

/** Replaces a transaction's splits, removing the old ones only once the new ones are saved. */
export async function replaceSplits(
  supabase: AnySupabase,
  coupleId: string,
  transactionId: string,
  splits: SplitInput[]
): Promise<void> {
  const { data: old, error: readError } = await supabase
    .from("transaction_splits")
    .select("id")
    .eq("transaction_id", transactionId);
  if (readError) throw new Error(`Could not read splits: ${readError.message}`);

  const { data: added, error: insertError } = await supabase
    .from("transaction_splits")
    .insert(
      splits.map((s) => ({
        transaction_id: transactionId,
        category_id: s.category_id,
        amount: s.amount,
      }))
    )
    .select("id");
  if (insertError) throw new Error(`Could not save splits: ${insertError.message}`);

  const remove = (rows: { id: string }[]) =>
    supabase.from("transaction_splits").delete().in("id", rows.map((r) => r.id));

  try {
    // No category of its own, so it isn't counted twice; marked so a sync leaves it alone.
    const { error } = await supabase
      .from("transactions")
      .update({ category_id: null, category_manually_set: true })
      .eq("id", transactionId)
      .eq("couple_id", coupleId);
    if (error) throw new Error(`Could not update the transaction: ${error.message}`);

    if (old.length > 0) {
      const { error: deleteError } = await remove(old);
      if (deleteError) throw new Error(`Could not remove old splits: ${deleteError.message}`);
    }
  } catch (err) {
    // Both sets together would count twice, so take the new ones back out.
    const { error } = await remove(added);
    if (error) console.error(`Could not undo new splits of ${transactionId}:`, error);
    throw err;
  }
}
