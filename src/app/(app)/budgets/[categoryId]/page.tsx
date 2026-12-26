import { getAuth } from "@/lib/supabase/auth";
import { redirect } from "next/navigation";
import CategoryDetailClient from "./CategoryDetailClient";
import { parseBudgetPeriod, budgetPeriodBounds } from "@/lib/budgetPeriod";
import type { CategoryRow, BudgetRow } from "../types";
import type { CategoryInfo, TxRow } from "../../transactions/types";
import { fetchAllRows, splitPortion } from "@/lib/spending";

export default async function CategoryDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ categoryId: string }>;
  searchParams: Promise<{ view?: string; month?: string; year?: string; from?: string; to?: string }>;
}) {
  const { categoryId } = await params;
  const sp = await searchParams;
  const activePeriod = parseBudgetPeriod(sp);
  const { startDate, endDate } = budgetPeriodBounds(activePeriod);

  const { supabase, profile } = await getAuth();
  const coupleId = profile?.couple_id ?? null;

  // Splits embedded directly to avoid a separate .in() call that can exceed URL limits.
  const TX_SELECT = `
    id, merchant_name, amount, date, is_pending, is_transfer, category_id, card_id,
    category:categories(id, name, icon, color),
    card:cards(institution_name, account_name, last_four),
    splits:transaction_splits(id, category_id, amount, category:categories(id, name, icon, color))
  `;

  let transactions: TxRow[] = [];
  const splitAmountOverrides: Record<string, number> = {};
  let allCategories: CategoryInfo[] = [];

  // None of these depend on each other, so fetch them in one parallel batch:
  // the category itself, its budget, its direct transactions, all categories, and
  // the split rows attributed to it.
  const [{ data: categoryData }, { data: budgetData }, directRows, catResult, splitLookup] =
    await Promise.all([
      supabase
        .from("categories")
        .select("id, name, icon, color, is_default")
        .eq("id", categoryId)
        .single(),
      coupleId
        ? supabase
            .from("budgets")
            .select("id, name, amount, period, category_id")
            .eq("couple_id", coupleId)
            .eq("category_id", categoryId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      coupleId
        ? fetchAllRows(() =>
            supabase
              .from("transactions")
              .select(TX_SELECT)
              .eq("couple_id", coupleId)
              .eq("category_id", categoryId) // direct transactions — category_id matches
              .gte("date", startDate)
              .lte("date", endDate)
          )
        : Promise.resolve([]),
      coupleId
        ? supabase.from("categories").select("id, name, icon, color").order("name")
        : Promise.resolve({ data: [] }),
      // All split rows attributed to this category (no date filter — filter by parent tx date below)
      coupleId
        ? fetchAllRows<{ transaction_id: string; amount: number }>(() =>
            supabase
              .from("transaction_splits")
              .select("transaction_id, amount")
              .eq("category_id", categoryId)
          )
        : Promise.resolve([]),
    ]);

  if (!categoryData) redirect("/budgets");
  const category = categoryData as CategoryRow;
  const budget = (budgetData as BudgetRow | null) ?? null;

  if (coupleId) {
    const catData = catResult.data;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const directTxs = directRows.map((tx: any) => ({ ...tx, splits: tx.splits ?? [] })) as TxRow[];
    const directTxIds = new Set(directTxs.map((t) => t.id));

    // Build map: parent tx id → split amount for this category
    // (splitLookup only contains splits for THIS category, used to find parent tx IDs
    //  and to compute the per-category spend amount for the progress bar)
    const splitsByTxId = new Map<string, number>();
    for (const s of splitLookup) {
      // One transaction can have several portions in the same category.
      splitsByTxId.set(s.transaction_id, (splitsByTxId.get(s.transaction_id) ?? 0) + Number(s.amount));
    }

    // Fetch the parent transactions that were split into this category
    // (they have category_id = null so the direct query missed them)
    const splitParentTxs: TxRow[] = [];
    const splitParentIds = [...splitsByTxId.keys()].filter((id) => !directTxIds.has(id));

    // In short lists: a long .in() overflows the request URL and silently returns nothing.
    const idLists = [];
    for (let i = 0; i < splitParentIds.length; i += 100) idLists.push(splitParentIds.slice(i, i + 100));
    const parentPages = await Promise.all(
      idLists.map((ids) =>
        fetchAllRows(() =>
          supabase
            .from("transactions")
            .select(TX_SELECT)
            .eq("couple_id", coupleId)
            .in("id", ids)
            .gte("date", startDate)
            .lte("date", endDate)
        )
      )
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    splitParentTxs.push(...(parentPages.flat().map((tx: any) => ({ ...tx, splits: tx.splits ?? [] })) as TxRow[]));

    // Merge and re-sort by date descending
    const allBaseTxs = [...directTxs, ...splitParentTxs].sort((a, b) =>
      b.date.localeCompare(a.date)
    );

    // Build splitAmountOverrides — for split-parent transactions, show only this
    // category's portion of the total amount in the list and progress bar.
    for (const tx of allBaseTxs) {
      if (splitsByTxId.has(tx.id)) {
        splitAmountOverrides[tx.id] = splitPortion(tx.amount, splitsByTxId.get(tx.id)!);
      }
    }

    transactions = allBaseTxs;
    allCategories = (catData ?? []) as CategoryInfo[];
  }

  // Net spending — use the split amount for split transactions, full amount otherwise
  const spent = transactions.reduce((s, tx) => {
    const amt = splitAmountOverrides[tx.id] ?? tx.amount;
    return s + amt;
  }, 0);

  return (
    <CategoryDetailClient
      category={category}
      budget={budget}
      transactions={transactions}
      allCategories={allCategories}
      spent={spent}
      activePeriod={activePeriod}
      splitAmountOverrides={splitAmountOverrides}
    />
  );
}
