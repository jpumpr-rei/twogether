import { getAuth } from "@/lib/supabase/auth";
import BudgetsClient from "./BudgetsClient";
import { parseBudgetPeriod, budgetPeriodBounds, comparisonBounds } from "@/lib/budgetPeriod";
import {
  SPEND_COLUMNS,
  fetchAllRows,
  spendByCategory,
  toSpendPoints,
  totalCategorized,
  type SpendPoint,
  type SpendTx,
} from "@/lib/spending";
import type { CategoryRow, BudgetRow, BudgetSlot } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchSpending(supabase: any, coupleId: string, startDate: string, endDate: string) {
  const txs = await fetchAllRows<SpendTx>(() =>
    supabase
      .from("transactions")
      .select(SPEND_COLUMNS)
      .eq("couple_id", coupleId)
      .gte("date", startDate)
      .lte("date", endDate)
  );
  return toSpendPoints(txs);
}

export default async function BudgetsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; month?: string; year?: string; from?: string; to?: string }>;
}) {
  const sp = await searchParams;
  const activePeriod = parseBudgetPeriod(sp);
  const { startDate, endDate } = budgetPeriodBounds(activePeriod);
  const { prevBounds, yoyBounds } = comparisonBounds(activePeriod);

  const { supabase, profile } = await getAuth();
  const coupleId: string | null = profile?.couple_id ?? null;

  // Everything below is independent of everything else once we know the household,
  // so it all runs in a single parallel batch.
  const [categoriesResult, budgetsResult, currentSpend, prevSpend, yoySpend] = await Promise.all([
    coupleId
      ? supabase
          .from("categories")
          .select("id, name, icon, color")
          .or(`is_default.eq.true,couple_id.eq.${coupleId}`)
          .order("name")
      : supabase
          .from("categories")
          .select("id, name, icon, color")
          .eq("is_default", true)
          .order("name"),
    coupleId
      ? supabase
          .from("budgets")
          .select("id, name, amount, period, category_id")
          .eq("couple_id", coupleId)
      : Promise.resolve({ data: [] }),
    coupleId ? fetchSpending(supabase, coupleId, startDate, endDate) : Promise.resolve([] as SpendPoint[]),
    coupleId && prevBounds
      ? fetchSpending(supabase, coupleId, prevBounds.startDate, prevBounds.endDate)
      : Promise.resolve(null),
    coupleId && yoyBounds
      ? fetchSpending(supabase, coupleId, yoyBounds.startDate, yoyBounds.endDate)
      : Promise.resolve(null),
  ]);

  const categories = (categoriesResult.data ?? []) as CategoryRow[];
  const budgets = (budgetsResult.data ?? []) as BudgetRow[];

  // Spending for the selected period (per category, for slot assembly)
  const spending = spendByCategory(currentSpend);
  const periodTotal = totalCategorized(currentSpend);
  const prevSpent = prevSpend ? totalCategorized(prevSpend) : null;
  const yoySpent = yoySpend ? totalCategorized(yoySpend) : null;

  const budgetMap = new Map(budgets.map((b) => [b.category_id ?? "", b]));
  const slots: BudgetSlot[] = categories
    .map((cat) => ({
      category: cat,
      budget: budgetMap.get(cat.id) ?? null,
      spent: spending[cat.id] ?? 0,
    }))
    .sort((a, b) => {
      if (a.budget && b.budget) return b.budget.amount - a.budget.amount;
      if (a.budget) return -1;
      if (b.budget) return 1;
      return a.category.name.localeCompare(b.category.name);
    });

  return (
    <BudgetsClient
      slots={slots}
      activePeriod={activePeriod}
      totalSpent={periodTotal}
      prevSpent={prevSpent}
      yoySpent={yoySpent}
    />
  );
}
