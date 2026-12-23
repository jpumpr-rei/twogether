"use client";

import { useState, useTransition, useMemo } from "react";
import { useRouter } from "next/navigation";
import TransactionSheet from "../../transactions/TransactionSheet";
import DateFilterSheet from "@/components/ui/DateFilterSheet";
import EditAccountNameSheet from "../EditAccountNameSheet";
import ReplaceCardSheet from "./ReplaceCardSheet";
import { removeCard } from "../actions";
import { isCreditCard } from "@/lib/plaid/cardReplacement";
import {
  dateFilterLabel,
  dateFilterToSearch,
  type DateFilter,
} from "@/lib/dateFilter";
import type { TxRow, CategoryInfo } from "../../transactions/types";
import type { AccountCardRow } from "./page";

export default function AccountDetailClient({
  card,
  transactions,
  categories,
  activeFilter,
  cardId,
  ownerName,
  isOwner,
  reconnected,
}: {
  card: AccountCardRow;
  transactions: TxRow[];
  categories: CategoryInfo[];
  activeFilter: DateFilter;
  cardId: string;
  ownerName: string;
  /** Whether the signed-in user is the account holder (linked the bank). */
  isOwner: boolean;
  /** Back from reconnecting the bank to find a replacement card. */
  reconnected: boolean;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [selectedTx, setSelectedTx] = useState<TxRow | null>(null);
  const [search, setSearch] = useState("");
  const [showDateFilter, setShowDateFilter] = useState(false);
  const [showEditName, setShowEditName] = useState(false);
  const [cardName, setCardName] = useState(card.account_name);
  const [cardIsPrivate, setCardIsPrivate] = useState(card.is_private);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const canReplace = isOwner && isCreditCard(card);
  const [showReplace, setShowReplace] = useState(reconnected && canReplace);

  function refresh() {
    startTransition(() => router.refresh());
  }

  async function handleRemove() {
    setRemoving(true);
    try {
      await removeCard(cardId);
      router.replace("/accounts");
    } catch {
      setRemoving(false);
      setConfirmRemove(false);
    }
  }

  function handleFilterSelect(filter: DateFilter) {
    setShowDateFilter(false);
    router.push(`/accounts/${cardId}${dateFilterToSearch(filter)}`);
  }

  // Client-side search filter
  const filtered = useMemo(() => {
    if (!search.trim()) return transactions;
    const q = search.trim().toLowerCase();
    return transactions.filter((tx) =>
      (tx.merchant_name ?? "").toLowerCase().includes(q)
    );
  }, [transactions, search]);

  const dateLabel = dateFilterLabel(activeFilter);
  const isDateFiltered = activeFilter.type !== "all";

  const groups = groupByDate(filtered);

  // A private account is listed for both partners, but only its holder sees the transactions.
  const transactionsHidden = card.is_private && !isOwner;

  return (
    <div className="min-h-screen bg-gray-50 pb-24">
      {/* Header */}
      <div className="bg-white px-4 pt-14 pb-4 border-b border-gray-100">
        {/* Top row: back + actions */}
        <div className="flex items-center justify-between mb-3">
          <button
            onClick={() => router.back()}
            className="text-orange-500 font-medium text-base hover:opacity-75 active:opacity-60"
          >
            ← Back
          </button>
          {!transactionsHidden && (
            <div className="flex items-center gap-4">
              <button
                onClick={() => setShowEditName(true)}
                className="text-orange-500 font-medium text-sm hover:opacity-75 active:opacity-60"
              >
                Edit
              </button>
              <button
                onClick={() => setConfirmRemove(true)}
                className="text-red-400 font-medium text-sm hover:opacity-75 active:opacity-60"
              >
                Remove
              </button>
            </div>
          )}
        </div>
        {/* Account info */}
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-full bg-gray-100 flex items-center justify-center text-lg flex-shrink-0">
            💳
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="font-bold text-gray-900 text-base leading-tight truncate">
                {cardName}
              </h1>
              {cardIsPrivate && (
                <span className="text-[10px] font-semibold bg-gray-100 text-gray-400 px-1.5 py-0.5 rounded-full flex-shrink-0">
                  Private
                </span>
              )}
            </div>
            <p className="text-xs text-gray-400 capitalize">
              {card.institution_name} · {card.account_type}
              {card.last_four && ` ·· ${card.last_four}`}
              {" · "}<span className="text-gray-500 font-medium not-italic">{ownerName}</span>
            </p>
          </div>
          {canReplace && (
            <button
              onClick={() => setShowReplace(true)}
              className="text-orange-500 font-medium text-xs flex-shrink-0 hover:opacity-75 active:opacity-60"
            >
              Card replaced?
            </button>
          )}
        </div>
      </div>

      {transactionsHidden ? (
        <div className="px-4 pt-4">
          <div className="bg-white rounded-2xl p-8 text-center shadow-sm">
            <p className="text-2xl mb-2">🔒</p>
            <p className="text-gray-700 font-medium text-sm">
              Transactions hidden. Account set to private
            </p>
          </div>
        </div>
      ) : (
      <div className="px-4 pt-4 space-y-3">
        {/* Search */}
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none">
            🔍
          </span>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search merchants…"
            className="w-full bg-white border border-gray-200 rounded-xl pl-9 pr-8 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-orange-400 shadow-sm"
          />
          {search && (
            <button
              onClick={() => setSearch("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-300 hover:text-gray-500 active:text-gray-500 text-lg leading-none"
            >
              ×
            </button>
          )}
        </div>

        {/* Date filter chip */}
        <div className="flex gap-2">
          <button
            onClick={() => setShowDateFilter(true)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border shadow-sm hover:opacity-90 active:opacity-80 ${
              isDateFiltered
                ? "bg-orange-500 border-orange-500 text-white"
                : "bg-white border-gray-200 text-gray-700"
            }`}
          >
            <span>📅</span>
            <span>{dateLabel}</span>
            {isDateFiltered ? (
              <span
                role="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleFilterSelect({ type: "all" });
                }}
                className="opacity-80 hover:opacity-100 leading-none cursor-pointer"
              >
                ×
              </span>
            ) : (
              <span className="text-gray-400 text-[10px]">▾</span>
            )}
          </button>
        </div>

        {/* Transaction list */}
        {filtered.length === 0 ? (
          <div className="bg-white rounded-2xl p-8 text-center shadow-sm mt-2">
            <p className="text-gray-400 text-sm">
              {search.trim() || isDateFiltered
                ? "No transactions match your filters."
                : "No transactions for this account."}
            </p>
          </div>
        ) : (
          <div className="space-y-5 pb-4">
            {groups.map(({ label, txs }) => (
              <div key={label}>
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-2 px-1">
                  {label}
                </p>
                <div className="bg-white rounded-2xl shadow-sm divide-y divide-gray-50 overflow-hidden">
                  {txs.map((tx) => {
                    const hasSplits = tx.splits.length > 0;
                    const cat = hasSplits ? (tx.splits[0]?.category ?? null) : tx.category;
                    const iconBg = cat?.color ? cat.color + "22" : "#f3f4f6";
                    const isCredit = tx.amount < 0;

                    return (
                      <button
                        key={tx.id}
                        onClick={() => setSelectedTx(tx)}
                        className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 active:bg-gray-50 transition-colors"
                      >
                        <div
                          className="w-9 h-9 rounded-full flex items-center justify-center text-base flex-shrink-0"
                          style={{ backgroundColor: iconBg }}
                        >
                          {cat?.icon ?? "📦"}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-gray-900 truncate text-sm">
                            {tx.merchant_name ?? "Unknown merchant"}
                          </p>
                          <p className="text-xs text-gray-400 truncate">
                            {hasSplits ? (
                              tx.splits
                                .map((s) => s.category?.name ?? "Uncategorized")
                                .join(" · ")
                            ) : tx.category ? (
                              tx.category.name
                            ) : (
                              <span className="text-orange-400">Uncategorized</span>
                            )}
                            {tx.is_pending && (
                              <span className="ml-1 text-orange-400">· Pending</span>
                            )}
                          </p>
                        </div>
                        <span
                          className={`font-semibold text-sm tabular-nums flex-shrink-0 ${
                            isCredit ? "text-green-500" : "text-gray-800"
                          }`}
                        >
                          {isCredit ? "+" : ""}${Math.abs(tx.amount).toFixed(2)}
                        </span>
                        <span className="text-gray-300 text-xs ml-1">›</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {/* Sheets */}
      {selectedTx && (
        <TransactionSheet
          tx={selectedTx}
          categories={categories}
          onClose={() => setSelectedTx(null)}
          onSaved={() => {
            setSelectedTx(null);
            refresh();
          }}
        />
      )}

      {showDateFilter && (
        <DateFilterSheet
          activeFilter={activeFilter}
          onSelect={handleFilterSelect}
          onClose={() => setShowDateFilter(false)}
        />
      )}

      {showEditName && (
        <EditAccountNameSheet
          card={{ id: cardId, institution_name: card.institution_name, account_name: cardName, last_four: card.last_four, is_private: cardIsPrivate }}
          canChangePrivacy={isOwner}
          holderName={ownerName}
          onClose={() => setShowEditName(false)}
          onSaved={(name, isPrivate) => { setCardName(name); setCardIsPrivate(isPrivate); setShowEditName(false); refresh(); }}
        />
      )}

      {showReplace && (
        <ReplaceCardSheet
          cardId={cardId}
          lastFour={card.last_four}
          reconnected={reconnected}
          onClose={() => setShowReplace(false)}
          onReplaced={() => { setShowReplace(false); refresh(); }}
        />
      )}

      {confirmRemove && (
        <>
          <div className="fixed inset-0 bg-black/40 z-[60]" onClick={() => !removing && setConfirmRemove(false)} />
          <div className="fixed bottom-0 inset-x-0 bg-white rounded-t-3xl z-[70] px-5 pt-4 pb-8 shadow-2xl">
            <div className="w-10 h-1 bg-gray-200 rounded-full mx-auto mb-5" />
            <p className="font-bold text-gray-900 text-base mb-2">Remove account?</p>
            <p className="text-sm text-gray-500 mb-6">
              This will permanently delete{" "}
              <span className="font-medium text-gray-800">{cardName}</span> and all its
              transactions. This cannot be undone.
            </p>
            <button
              onClick={handleRemove}
              disabled={removing}
              className="w-full bg-red-500 text-white font-semibold rounded-xl py-3.5 text-sm disabled:opacity-50 hover:bg-red-600 active:bg-red-600 mb-3"
            >
              {removing ? "Removing…" : "Remove account"}
            </button>
            <button
              onClick={() => setConfirmRemove(false)}
              disabled={removing}
              className="w-full text-gray-500 font-medium py-2 text-sm hover:opacity-75 active:opacity-60"
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function groupByDate(txs: TxRow[]): { label: string; txs: TxRow[] }[] {
  const today = new Date().toISOString().split("T")[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split("T")[0];

  const map = new Map<string, TxRow[]>();
  for (const tx of txs) {
    if (!map.has(tx.date)) map.set(tx.date, []);
    map.get(tx.date)!.push(tx);
  }

  return Array.from(map.entries()).map(([date, txs]) => ({
    label:
      date === today
        ? "Today"
        : date === yesterday
        ? "Yesterday"
        : new Date(date + "T00:00:00").toLocaleDateString("default", {
            weekday: "short",
            month: "short",
            day: "numeric",
          }),
    txs,
  }));
}
