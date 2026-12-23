/**
 * Remembers a bank reconnect while the user is away on the bank's own site.
 *
 * Banks that use OAuth send the browser back to /plaid-oauth, where Link has to be reopened
 * with the same token it was started with.
 */
const KEY = "plaid-reconnect";
const MAX_AGE_MS = 30 * 60_000; // Plaid's update-mode tokens are short-lived

export type PendingReconnect = { token: string; cardId: string };

export function savePendingReconnect(pending: PendingReconnect) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...pending, at: Date.now() }));
  } catch {
    // Storage unavailable: banks without a redirect still work.
  }
}

export function readPendingReconnect(): PendingReconnect | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return saved && Date.now() - saved.at < MAX_AGE_MS ? saved : null;
  } catch {
    return null;
  }
}

export function clearPendingReconnect() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing was stored.
  }
}
