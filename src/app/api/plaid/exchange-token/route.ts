import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { plaidClient } from "@/lib/plaid/client";
import { createAdminClient } from "@/lib/supabase/admin";
import { deleteItemToken } from "@/lib/plaid/itemTokens";
import { saveLinkedCards, type LinkedAccount } from "@/lib/plaid/linkedCards";
import { syncCoupleForUser } from "@/lib/plaid/syncForUser";

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { public_token, institution_name, institution_id, accounts } =
    await request.json() as {
      public_token: string;
      institution_name: string;
      institution_id: string;
      accounts: LinkedAccount[];
    };

  void institution_id; // stored on cards via institution_name for now

  // Get or create couple_id
  const { data: profile } = await supabase
    .from("profiles")
    .select("couple_id")
    .eq("id", user.id)
    .single();

  let coupleId: string = profile?.couple_id ?? "";
  if (!coupleId) {
    const { data } = await supabase.rpc("create_couple_for_user");
    coupleId = (data as string | null) ?? "";
  }
  if (!coupleId) return NextResponse.json({ error: "No household found" }, { status: 400 });

  // Exchange public token for access token
  const tokenResponse = await plaidClient.itemPublicTokenExchange({ public_token });
  const accessToken = tokenResponse.data.access_token;
  const itemId = tokenResponse.data.item_id;

  const admin = createAdminClient();
  try {
    await saveLinkedCards(admin, {
      coupleId,
      ownerId: user.id,
      itemId,
      accessToken,
      institutionName: institution_name,
      accounts,
    });
  } catch (err) {
    console.error("Could not save the linked accounts:", err);
    // Don't leave behind a bank connection the app can't show or remove.
    await Promise.allSettled([
      plaidClient.itemRemove({ access_token: accessToken }),
      deleteItemToken(admin, itemId),
    ]);
    return NextResponse.json(
      { error: "Couldn't save your accounts. Please connect again." },
      { status: 500 }
    );
  }

  // Initial transaction sync (best-effort — don't fail the connection).
  // The sync uses transactionsSync with no cursor on first call, fetching
  // ~24 months of history and storing the cursor for future incremental syncs.
  try {
    await syncCoupleForUser(supabase, coupleId, user.id);
  } catch (err) {
    console.error("Transaction sync failed (non-fatal):", err);
  }

  return NextResponse.json({ success: true });
}

