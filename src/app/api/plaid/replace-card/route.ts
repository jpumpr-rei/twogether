/**
 * Follow an account whose card was replaced.
 *
 *   { card_id }              -> the bank's credit accounts that could be the new card
 *   { card_id, account_id }  -> make the card follow that account, and sync
 *
 * With `allow_unusual: true`, also applies changes the safety check stopped (see syncGuard.ts).
 */
import { NextResponse } from "next/server";
import { plaidClient } from "@/lib/plaid/client";
import { getHeldCard } from "@/lib/plaid/heldCard";
import { syncCoupleForUser } from "@/lib/plaid/syncForUser";
import {
  canRecordReplacement,
  isCreditCard,
  unlinkedCreditAccounts,
  type LiveAccount,
} from "@/lib/plaid/cardReplacement";

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const held = await getHeldCard(body.card_id);
  if (!held || !isCreditCard(held.card)) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }
  const { supabase, user, coupleId, card, accessToken, itemId } = held;

  if (!canRecordReplacement(card)) {
    console.error("replace-card: run supabase/migration_card_replacement.sql first");
    return NextResponse.json(
      { error: "Card replacement isn't set up yet — the database needs an update" },
      { status: 503 }
    );
  }

  const { data: itemCards, error } = await supabase
    .from("cards")
    .select("plaid_account_id, plaid_previous_account_ids")
    .eq("couple_id", coupleId)
    .eq("plaid_item_id", itemId);
  if (error) return NextResponse.json({ error: "Please try again" }, { status: 500 });

  let live: LiveAccount[];
  try {
    live = (await plaidClient.accountsGet({ access_token: accessToken })).data.accounts;
  } catch (err) {
    // Usually an expired bank login, which reconnecting fixes.
    console.error("replace-card: could not list accounts:", err instanceof Error ? err.message : err);
    return NextResponse.json({ candidates: [] });
  }
  const candidates = unlinkedCreditAccounts(itemCards ?? [], live);

  if (body.account_id === undefined) {
    return NextResponse.json({
      candidates: candidates.map((a) => ({ id: a.account_id, name: a.name, mask: a.mask })),
    });
  }

  if (!candidates.some((a) => a.account_id === body.account_id)) {
    return NextResponse.json({ error: "That card is no longer available" }, { status: 409 });
  }

  let paused = false;
  try {
    ({ paused } = await syncCoupleForUser(supabase, coupleId, user.id, {
      replacement: { cardId: card.id, accountId: body.account_id },
      allowUnusual: body.allow_unusual === true,
    }));
  } catch (err) {
    console.error("replace-card: sync failed:", err);
  }

  // The sync also covers other banks, so check this card rather than its overall result.
  const { data: updated } = await supabase
    .from("cards")
    .select("plaid_account_id")
    .eq("id", card.id)
    .single();
  if (updated?.plaid_account_id !== body.account_id) {
    return NextResponse.json(
      {
        error: paused
          ? "Switching would delete or repeat many saved charges, so nothing was changed."
          : "Couldn't switch cards — please try again",
        paused,
      },
      { status: 502 }
    );
  }
  return NextResponse.json({ success: true });
}
