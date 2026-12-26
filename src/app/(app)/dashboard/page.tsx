import { getAuth } from "@/lib/supabase/auth";
import { SPEND_COLUMNS, fetchAllRows, toSpendPoints, type SpendTx } from "@/lib/spending";
import DashboardClient from "./DashboardClient";

export type CategoryInfo = {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
};

export type RecentTx = {
  id: string;
  merchant_name: string | null;
  amount: number;
  date: string;
  category_id: string | null;
};

export type BudgetInfo = {
  category_id: string | null;
  amount: number;
  period: string;
};

export default async function DashboardPage() {
  const { supabase, user, profile } = await getAuth();

  const name = (profile?.display_name ?? user.email?.split("@")[0] ?? "there").split(" ")[0];
  const coupleId = profile?.couple_id ?? null;

  if (!coupleId) {
    return (
      <div className="px-4 pt-12 pb-24 space-y-6">
        <div>
          <p className="text-gray-500 text-sm">Good to see you,</p>
          <h1 className="text-2xl font-bold text-gray-900">{name} 👋</h1>
        </div>
        <div className="bg-orange-50 border border-orange-100 rounded-2xl p-6 text-center space-y-3">
          <p className="text-3xl">💑</p>
          <p className="font-semibold text-gray-800">Connect with your partner</p>
          <p className="text-sm text-gray-500">
            Share an invite code to link accounts and start tracking budgets together.
          </p>
        </div>
      </div>
    );
  }

  // The annual chart shows this year and the two before it, in full.
  const startDate = `${new Date().getFullYear() - 2}-01-01`;

  const [spendTxs, { data: catData }, { data: recentData }, { data: budgetData }] = await Promise.all([
    fetchAllRows<SpendTx>(() =>
      supabase
        .from("transactions")
        .select(SPEND_COLUMNS)
        .eq("couple_id", coupleId)
        .gte("date", startDate)
    ),
    supabase
      .from("categories")
      .select("id, name, icon, color")
      .or(`is_default.eq.true,couple_id.eq.${coupleId}`)
      .order("name"),
    supabase
      .from("transactions")
      .select("id, merchant_name, amount, date, category_id")
      .eq("couple_id", coupleId)
      .order("date", { ascending: false })
      .limit(5),
    supabase
      .from("budgets")
      .select("category_id, amount, period")
      .eq("couple_id", coupleId),
  ]);

  return (
    <DashboardClient
      name={name}
      transactions={toSpendPoints(spendTxs)}
      categories={(catData ?? []) as CategoryInfo[]}
      recentTransactions={(recentData ?? []) as RecentTx[]}
      budgets={(budgetData ?? []) as BudgetInfo[]}
    />
  );
}
