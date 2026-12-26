"use client";

import { useCallback, useEffect, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import { clearPendingReconnect, savePendingReconnect } from "@/lib/plaid/pendingReconnect";

type Candidate = { id: string; name: string; mask: string | null };

async function post(url: string, body: object) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || "Something went wrong. Please try again.", {
      cause: data.paused ? "paused" : undefined,
    });
  }
  return data;
}

const messageOf = (err: unknown) =>
  err instanceof Error ? err.message : "Something went wrong. Please try again.";

export default function ReplaceCardSheet({
  cardId,
  lastFour,
  reconnected: initiallyReconnected,
  onClose,
  onReplaced,
}: {
  cardId: string;
  lastFour: string | null;
  /** True when the user has just come back from reconnecting on the bank's site. */
  reconnected: boolean;
  onClose: () => void;
  onReplaced: () => void;
}) {
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const [reconnected, setReconnected] = useState(initiallyReconnected);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // "link", or the account being saved
  const [error, setError] = useState<string | null>(null);
  // The account whose switch was stopped by the safety check; choosing it again goes ahead.
  const [pausedId, setPausedId] = useState<string | null>(null);

  const load = useCallback(
    () =>
      post("/api/plaid/replace-card", { card_id: cardId }).then(
        (data) => setCandidates(data.candidates),
        (err) => {
          setCandidates([]);
          setError(messageOf(err));
        }
      ),
    [cardId]
  );

  useEffect(() => {
    load();
  }, [load]);

  const { open, ready } = usePlaidLink({
    token,
    onSuccess: async () => {
      // Update mode keeps the same access token, so there is nothing to exchange.
      clearPendingReconnect();
      setToken(null);
      setCandidates(null);
      setReconnected(true);
      await load();
      setBusy(null);
    },
    onExit: (err) => {
      clearPendingReconnect();
      setToken(null);
      setBusy(null);
      if (err) setError(err.display_message || "The bank connection was closed.");
    },
  });

  useEffect(() => {
    if (ready && token) open();
  }, [ready, token, open]);

  async function reconnect() {
    setBusy("link");
    setError(null);
    try {
      const { link_token } = await post("/api/plaid/create-link-token", { card_id: cardId });
      savePendingReconnect({ token: link_token, cardId });
      setToken(link_token);
    } catch (err) {
      setError(messageOf(err));
      setBusy(null);
    }
  }

  async function choose(accountId: string) {
    setBusy(accountId);
    setError(null);
    try {
      await post("/api/plaid/replace-card", {
        card_id: cardId,
        account_id: accountId,
        allow_unusual: accountId === pausedId,
      });
      onReplaced();
    } catch (err) {
      setPausedId(err instanceof Error && err.cause === "paused" ? accountId : null);
      setError(messageOf(err));
      setBusy(null);
    }
  }

  const found = (candidates?.length ?? 0) > 0;

  return (
    <>
      <div className="fixed inset-0 bg-black/40 z-[60]" onClick={() => !busy && onClose()} />
      <div className="fixed bottom-0 inset-x-0 bg-white rounded-t-3xl z-[70] px-5 pt-4 pb-8 shadow-2xl">
        <div className="w-10 h-1 bg-gray-200 rounded-full mx-auto mb-5" />
        <p className="font-bold text-gray-900 text-base mb-2">Card replaced?</p>
        <p className="text-sm text-gray-500 mb-5">
          {candidates === null
            ? "Looking for your new card…"
            : found
            ? `Choose the card that replaced ${lastFour ? `·· ${lastFour}` : "this one"}. Its transactions will show up in this account, and your history stays.`
            : reconnected
            ? "Your bank is connected, but it isn't sharing a new card. If the new card kept the same account, its transactions will appear at the next sync. Otherwise, try again in a day or two."
            : "Your bank hasn't shared the new card yet. Reconnect, keep the accounts already selected, and add the new card."}
        </p>

        {candidates?.map((c) => (
          <button
            key={c.id}
            onClick={() => choose(c.id)}
            disabled={busy !== null}
            className="w-full flex items-center justify-between gap-3 border border-gray-200 rounded-xl px-4 py-3 mb-3 text-left text-sm hover:bg-gray-50 active:bg-gray-50 disabled:opacity-50"
          >
            <span className="font-medium text-gray-900 truncate">
              {c.name}
              {c.mask && <span className="text-gray-400"> ·· {c.mask}</span>}
            </span>
            <span className="text-orange-500 font-semibold flex-shrink-0">
              {busy === c.id ? "Switching…" : pausedId === c.id ? "Switch anyway" : "Use this"}
            </span>
          </button>
        ))}

        {error && <p className="text-xs text-red-500 mb-3">{error}</p>}

        {candidates !== null && (
          <button
            onClick={reconnect}
            disabled={busy !== null}
            className={
              found
                ? "w-full text-orange-500 font-medium py-2 text-sm disabled:opacity-50 hover:opacity-75 active:opacity-60"
                : "w-full bg-orange-500 text-white font-semibold rounded-xl py-3.5 text-sm disabled:opacity-50 hover:bg-orange-600 active:bg-orange-600 mb-3"
            }
          >
            {busy === "link" ? "Connecting…" : found ? "Not listed? Reconnect bank" : "Reconnect bank"}
          </button>
        )}
        <button
          onClick={onClose}
          disabled={busy !== null}
          className="w-full text-gray-500 font-medium py-2 text-sm hover:opacity-75 active:opacity-60"
        >
          Cancel
        </button>
      </div>
    </>
  );
}
