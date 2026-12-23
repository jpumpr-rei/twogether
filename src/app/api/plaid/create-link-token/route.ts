import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { plaidClient } from "@/lib/plaid/client";
import { getHeldCard } from "@/lib/plaid/heldCard";
import { CountryCode, Products } from "plaid";

/** With `{ card_id }`, reopens that card's existing bank login so new accounts can be shared. */
export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { card_id } = await request.json().catch(() => ({}));
  const held = card_id === undefined ? null : await getHeldCard(card_id);
  if (card_id !== undefined && !held) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  // Use explicit app URL, or fall back to Vercel's auto-set hostname.
  // Strip any trailing slash so redirect_uri never gets a double slash.
  const rawUrl =
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  const appUrl = rawUrl ? rawUrl.replace(/\/$/, "") : null;

  const response = await plaidClient.linkTokenCreate({
    user: { client_user_id: user.id },
    client_name: "Twogether",
    ...(held
      ? { access_token: held.accessToken, update: { account_selection_enabled: true } }
      : { products: [Products.Transactions] }),
    country_codes: [CountryCode.Us],
    language: "en",
    ...(appUrl && { redirect_uri: `${appUrl}/plaid-oauth` }),
  });

  return NextResponse.json({ link_token: response.data.link_token });
}
