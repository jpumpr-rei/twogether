"use server";

import { createClient } from "@/lib/supabase/server";
import { getClaimsUser } from "@/lib/supabase/auth";
import { revalidatePath } from "next/cache";
import { fetchAllRows } from "@/lib/spending";
import { replaceSplits, updateUnsplit, type SplitInput } from "@/lib/transactions/edits";

// Shared helper — resolves the authenticated user's couple_id and verifies
// the given transaction belongs to it. Returns couple_id on success.
async function getVerifiedCoupleId(transactionId: string): Promise<string> {
  const supabase = await createClient();
  const user = await getClaimsUser(supabase);
  if (!user) throw new Error("Not authenticated");

  const { data: tx } = await supabase
    .from("transactions")
    .select("couple_id")
    .eq("id", transactionId)
    .single();
  if (!tx) throw new Error("Transaction not found");

  return tx.couple_id;
}

export async function recategorize(
  transactionId: string,
  newCategoryId: string | null,
  applyToAll: boolean,
  merchantName: string | null
) {
  const supabase = await createClient();
  const coupleId = await getVerifiedCoupleId(transactionId);

  let ids = [transactionId];
  if (applyToAll && merchantName) {
    const all = await fetchAllRows<{ id: string }>(() =>
      supabase
        .from("transactions")
        .select("id")
        .eq("couple_id", coupleId)
        .eq("merchant_name", merchantName)
    );
    ids = all.map((t) => t.id);
  }
  await updateUnsplit(supabase, coupleId, ids, { category_id: newCategoryId, is_transfer: false });

  revalidatePath("/transactions");
  revalidatePath("/budgets");
}

export async function bulkRecategorize(
  transactionIds: string[],
  categoryId: string | null
) {
  if (!transactionIds.length) return;
  const supabase = await createClient();
  const user = await getClaimsUser(supabase);
  if (!user) throw new Error("Not authenticated");

  const { data: profile } = await supabase
    .from("profiles")
    .select("couple_id")
    .eq("id", user.id)
    .single();
  if (!profile?.couple_id) throw new Error("No household");

  await updateUnsplit(supabase, profile.couple_id, transactionIds, { category_id: categoryId });

  revalidatePath("/transactions");
  revalidatePath("/budgets");
}

export async function markAsPayment(transactionId: string, asPayment: boolean) {
  const supabase = await createClient();
  const coupleId = await getVerifiedCoupleId(transactionId);

  await updateUnsplit(
    supabase,
    coupleId,
    [transactionId],
    asPayment ? { is_transfer: true, category_id: null } : { is_transfer: false }
  );

  revalidatePath("/transactions");
  revalidatePath("/budgets");
}

export async function saveSplits(transactionId: string, splits: SplitInput[]) {
  if (splits.length === 0) throw new Error("No splits to save");
  const supabase = await createClient();
  const coupleId = await getVerifiedCoupleId(transactionId); // auth + ownership check

  await replaceSplits(supabase, coupleId, transactionId, splits);

  revalidatePath("/transactions");
  revalidatePath("/budgets");
}
