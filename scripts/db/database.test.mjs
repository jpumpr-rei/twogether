// The app's data code against a real database (see harness.mjs), with only the bank faked.
// Run with: npm run test:db
//
// Everything runs twice: on the database as it was before migration_private_bank_tokens.sql, and
// again after it, because the app has to work in both states while the migration is rolled out.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startDatabase } from "./harness.mjs";
import { plaidClient } from "../../src/lib/plaid/client.ts";
import { syncCouple } from "../../src/lib/plaid/syncCouple.ts";
import { deleteItemToken, readItemTokens } from "../../src/lib/plaid/itemTokens.ts";
import { deleteCard, saveLinkedCards } from "../../src/lib/plaid/linkedCards.ts";
import { replaceSplits, updateUnsplit } from "../../src/lib/transactions/edits.ts";

// ── A pretend bank ───────────────────────────────────────────────────────────
// token -> { accounts, changes: [{ added, modified, removed }, …] }; the cursor is an index.
const bank = new Map();
plaidClient.accountsGet = async ({ access_token }) => {
  return { data: { accounts: bank.get(access_token).accounts } };
};
plaidClient.transactionsSync = async ({ access_token, cursor }) => {
  const { changes } = bank.get(access_token);
  const rest = changes.slice(Number(cursor ?? 0));
  const all = (kind) => rest.flatMap((c) => c[kind] ?? []);
  return {
    data: {
      added: all("added"), modified: all("modified"), removed: all("removed"),
      next_cursor: String(changes.length), has_more: false,
    },
  };
};

let db;
let admin;
const quiet = console.error;
before(async () => {
  console.error = () => {}; // The app logs the failures these tests cause on purpose
  db = await startDatabase();
  admin = db.admin();
});
after(async () => {
  console.error = quiet;
  await db?.stop();
});

/** Links a new bank login with `count` credit accounts. */
async function linkBank({ coupleId, users: [ownerId] }, count = 1) {
  const itemId = `item-${randomUUID()}`;
  const token = `token-${randomUUID()}`;
  const accounts = Array.from({ length: count }, (_, i) => ({
    id: `acct-${randomUUID()}`, name: `Card ${i}`, type: "credit", subtype: "credit card", mask: `000${i}`,
  }));
  bank.set(token, { accounts: accounts.map((a) => ({ ...a, account_id: a.id })), changes: [] });
  await saveLinkedCards(admin, {
    coupleId, ownerId, itemId, accessToken: token, institutionName: "Test Bank", accounts,
  });
  const { data } = await admin.from("cards").select("id, plaid_item_id, plaid_account_id").eq("plaid_item_id", itemId);
  const cards = accounts.map((a) => data.find((c) => c.plaid_account_id === a.id));
  return { itemId, token, accounts, cards, changes: bank.get(token).changes };
}

const charge = (account, over = {}) => ({
  transaction_id: randomUUID(), account_id: account.id, merchant_name: "Cafe", amount: 10,
  iso_currency_code: "USD", date: "2026-10-01", pending: false, pending_transaction_id: null,
  personal_finance_category: null, ...over,
});
const charges = (account, count) =>
  Array.from({ length: count }, (_, i) => charge(account, { amount: i + 1 }));
const removal = (txs) => txs.map((t) => ({ transaction_id: t.transaction_id, account_id: t.account_id }));

async function ok(query) {
  const { data, error } = await query;
  assert.equal(error, null);
  return data;
}
const saved = (coupleId) =>
  ok(admin.from("transactions").select("*, splits:transaction_splits(category_id, amount)")
    .eq("couple_id", coupleId).order("amount"));
const cursorOf = async (card) =>
  (await ok(admin.from("cards").select("plaid_sync_cursor").eq("id", card.id).single())).plaid_sync_cursor;
const lastSynced = async (coupleId) =>
  (await ok(admin.from("couples").select("last_synced_at").eq("id", coupleId).single())).last_synced_at;

function suite() {
  test("a pending charge keeps its splits when it settles", async () => {
    const home = db.household();
    const { accounts, changes } = await linkBank(home);
    const pending = charge(accounts[0], { pending: true });
    changes.push({ added: [pending] });
    assert.deepEqual(await syncCouple(admin, home.coupleId), { synced: 1, errors: [], paused: false });

    const [row] = await saved(home.coupleId);
    await replaceSplits(db.as(home.users[0]), home.coupleId, row.id, [
      { category_id: null, amount: 4 }, { category_id: null, amount: 6 },
    ]);
    changes.push({
      added: [charge(accounts[0], { amount: 20, pending_transaction_id: pending.transaction_id })],
      removed: removal([pending]),
    });
    assert.deepEqual((await syncCouple(admin, home.coupleId)).errors, []);

    const rows = await saved(home.coupleId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, row.id);
    assert.deepEqual(rows[0].splits.map((s) => s.amount).sort((a, b) => a - b), [8, 12]);
  });

  test("a charge that can't be saved is reported, and saved by a later sync", async () => {
    const home = db.household();
    const { accounts, cards, changes } = await linkBank(home);
    const bad = charge(accounts[0], { amount: 1e12 }); // more than the column can hold
    changes.push({ added: [charge(accounts[0]), bad] });

    const { errors } = await syncCouple(admin, home.coupleId);
    assert.match(errors[0], /^1 transaction couldn't be saved/);
    assert.equal((await saved(home.coupleId)).length, 1, "the other charge is saved");
    assert.equal(await cursorOf(cards[0]), null, "the sync position must not move on");
    assert.equal(await lastSynced(home.coupleId), null);

    bad.amount = 25;
    assert.deepEqual((await syncCouple(admin, home.coupleId)).errors, []);
    assert.deepEqual((await saved(home.coupleId)).map((t) => t.amount), [10, 25]);
    assert.equal(await cursorOf(cards[0]), "1");
    assert.notEqual(await lastSynced(home.coupleId), null);
  });

  test("a failed read is an error, not 'nothing to sync'", async () => {
    const home = db.household();
    await linkBank(home);
    for (const table of ["cards", "categories"]) {
      const broken = db.admin((method, path) => method === "GET" && path.startsWith(`/${table}?`) && "down");
      await assert.rejects(syncCouple(broken, home.coupleId), /down/);
    }
  });

  test("a sync that would delete a lot of history stops until the user confirms", async () => {
    const home = db.household();
    const { accounts, cards, changes } = await linkBank(home);
    const history = charges(accounts[0], 30);
    changes.push({ added: history });
    await syncCouple(admin, home.coupleId);
    changes.push({ removed: removal(history) });

    const stopped = await syncCouple(admin, home.coupleId);
    assert.equal(stopped.paused, true);
    assert.equal((await saved(home.coupleId)).length, 30);
    assert.equal(await cursorOf(cards[0]), "1");

    const forced = await syncCouple(admin, home.coupleId, { allowUnusual: true });
    assert.deepEqual([forced.paused, forced.errors], [false, []]);
    assert.equal((await saved(home.coupleId)).length, 0);
  });

  test("a sync that would save history twice stops", async () => {
    const home = db.household();
    const { accounts, changes } = await linkBank(home);
    changes.push({ added: charges(accounts[0], 30) });
    await syncCouple(admin, home.coupleId);
    changes.push({ added: charges(accounts[0], 30) }); // the same charges under new ids

    assert.equal((await syncCouple(admin, home.coupleId)).paused, true);
    assert.equal((await saved(home.coupleId)).length, 30);
  });

  test("a replaced card brings its history along without duplicates or a pause", async () => {
    const home = db.household();
    const { token, accounts, cards, changes } = await linkBank(home);
    const history = charges(accounts[0], 30);
    changes.push({ added: history });
    await syncCouple(admin, home.coupleId);
    const [first] = await saved(home.coupleId);
    const [category] = await ok(admin.from("categories").select("id").limit(1));
    await updateUnsplit(db.as(home.users[0]), home.coupleId, [first.id], { category_id: category.id });

    const fresh = { ...accounts[0], id: `acct-${randomUUID()}`, mask: "0009" };
    bank.get(token).accounts = [{ ...fresh, account_id: fresh.id }];
    changes.push({
      added: [...history.map((t) => ({ ...t, transaction_id: randomUUID(), account_id: fresh.id })),
        charge(fresh, { amount: 99, date: "2026-10-05" })],
      removed: removal(history),
    });

    const result = await syncCouple(admin, home.coupleId);
    assert.deepEqual([result.errors, result.paused], [[], false]);
    const rows = await saved(home.coupleId);
    assert.equal(rows.length, 31);
    assert.ok(rows.every((t) => t.card_id === cards[0].id));
    assert.equal(rows[0].category_id, category.id);
  });

  test("a split that can't be saved leaves the old one untouched", async () => {
    const home = db.household();
    const { accounts, changes } = await linkBank(home);
    changes.push({ added: [charge(accounts[0])] });
    await syncCouple(admin, home.coupleId);
    const [{ id }] = await saved(home.coupleId);
    const [user] = home.users;
    const amounts = async () =>
      (await saved(home.coupleId))[0].splits.map((s) => s.amount).sort((a, b) => a - b);
    const portions = (...list) => list.map((amount) => ({ category_id: null, amount }));

    await replaceSplits(db.as(user), home.coupleId, id, portions(3, 7));
    assert.deepEqual(await amounts(), [3, 7]);

    let deletes = 0;
    const failures = {
      insert: (m, p) => m === "POST" && p.startsWith("/transaction_splits"),
      update: (m, p) => m === "PATCH" && p.startsWith("/transactions"),
      "first delete": (m) => m === "DELETE" && deletes++ === 0,
    };
    for (const [step, fails] of Object.entries(failures)) {
      const flaky = db.as(user, (m, p) => fails(m, p) && "down");
      await assert.rejects(replaceSplits(flaky, home.coupleId, id, portions(5, 5)), /down/, step);
      assert.deepEqual(await amounts(), [3, 7], `after a failed ${step}`);
    }

    // A category change that fails must not drop the split either.
    const flaky = db.as(user, (m, p) => failures.update(m, p) && "down");
    await assert.rejects(updateUnsplit(flaky, home.coupleId, [id], { category_id: null }), /down/);
    assert.deepEqual(await amounts(), [3, 7]);

    await replaceSplits(db.as(user), home.coupleId, id, portions(5, 5));
    assert.deepEqual(await amounts(), [5, 5]);
  });

  test("a change to more than 1000 transactions reaches all of them", async () => {
    const home = db.household();
    const { cards } = await linkBank(home);
    db.sql(`insert into public.transactions (couple_id, card_id, amount, date)
      select '${home.coupleId}', '${cards[0].id}', n, '2026-10-01' from generate_series(1, 1200) n`);
    const ids = db.sql(`select id from public.transactions where couple_id = '${home.coupleId}'`).split("\n");
    await updateUnsplit(db.as(home.users[0]), home.coupleId, ids, { is_transfer: true });
    assert.equal(db.sql(`select count(*) from public.transactions
      where couple_id = '${home.coupleId}' and is_transfer and category_manually_set`), "1200");
  });

  test("households are separate, and a private account's charges are only its holder's", async () => {
    const home = db.household(2);
    const other = db.household();
    const { accounts, cards, changes } = await linkBank(home, 2);
    changes.push({ added: [charge(accounts[0], { amount: 1 }), charge(accounts[1], { amount: 2 })] });
    await syncCouple(admin, home.coupleId);
    const [holder, partner] = home.users.map((id) => db.as(id));
    const seen = async (client) =>
      (await ok(client.from("transactions").select("amount").order("amount"))).map((t) => t.amount);

    const hide = { is_private: true };
    assert.ok((await partner.from("cards").update(hide).eq("id", cards[1].id)).error, "not the partner's to hide");
    await ok(holder.from("cards").update(hide).eq("id", cards[1].id));

    assert.deepEqual(await seen(holder), [1, 2]);
    assert.deepEqual(await seen(partner), [1]);
    assert.deepEqual(await seen(db.as(other.users[0])), []);
    assert.deepEqual(await seen(db.anon()), []);
    await ok(partner.from("cards").update({ account_name: "Renamed" }).eq("id", cards[0].id));

    // Only the holder can remove it, and the bank login is kept while another account uses it.
    await assert.rejects(deleteCard(partner, admin, cards[1]), /Only the account holder/);
    assert.deepEqual(await seen(holder), [1, 2]);
    assert.deepEqual(await deleteCard(holder, admin, cards[1]), { unusedItemId: null });
    assert.deepEqual(await deleteCard(partner, admin, cards[0]), { unusedItemId: cards[0].plaid_item_id });
    assert.deepEqual(await seen(holder), []);
  });

  test("linking can't take over an account someone else linked", async () => {
    const home = db.household(2);
    const { accounts, cards } = await linkBank(home);
    const link = (coupleId, ownerId) =>
      saveLinkedCards(admin, {
        coupleId, ownerId, itemId: "stolen", accessToken: "x", institutionName: "X", accounts,
      });
    const other = db.household();
    await assert.rejects(link(other.coupleId, other.users[0]), /already linked/);
    await assert.rejects(link(home.coupleId, home.users[1]), /already linked/);
    const card = await ok(admin.from("cards").select("*").eq("id", cards[0].id).single());
    assert.deepEqual([card.couple_id, card.owner_id], [home.coupleId, home.users[0]]);
    assert.equal((await readItemTokens(admin, ["stolen"])).size, 0);
  });

  test("a bank login keeps syncing after its holder joins another household", async () => {
    const old = db.household();
    const target = db.household();
    const { accounts, changes } = await linkBank(old);
    changes.push({ added: [charge(accounts[0])] });
    await syncCouple(admin, old.coupleId);
    const code = db.sql(`select invite_code from public.couples where id = '${target.coupleId}'`);
    assert.deepEqual(
      await ok(db.as(old.users[0]).rpc("join_couple_by_code", { p_invite_code: code })), { success: true });

    changes.push({ added: [charge(accounts[0], { amount: 11 })] });
    assert.deepEqual((await syncCouple(admin, target.coupleId)).errors, []);
    assert.deepEqual((await saved(target.coupleId)).map((t) => t.amount), [10, 11]);
  });
}

describe("before the token migration", suite);

describe("the token migration", () => {
  const MIGRATION = "migration_private_bank_tokens.sql";

  test("changes nothing if a token could be lost", () => {
    const { coupleId, users } = db.household();
    db.sql(`insert into public.cards (couple_id, owner_id, institution_name, account_name, plaid_access_token)
      values ('${coupleId}', '${users[0]}', 'X', 'No item', 'orphan')`);
    assert.throws(() => db.runFile(MIGRATION), /could not be moved/);
    assert.equal(db.sql("select to_regclass('public.plaid_tokens') is null"), "t");
    assert.notEqual(db.sql("select count(plaid_access_token) from public.cards"), "0");
    db.sql("delete from public.cards where plaid_access_token = 'orphan'");
  });

  test("moves every token, and running it again is harmless", async () => {
    const home = db.household();
    const { itemId, token, accounts, changes } = await linkBank(home, 2);
    const items = db.sql("select count(distinct plaid_item_id) from public.cards");

    assert.equal(db.runFile(MIGRATION), `${items}|${items}|f`);
    assert.equal(db.runFile(MIGRATION), `${items}|${items}|f`);
    await db.waitForTable("plaid_tokens");

    assert.equal((await readItemTokens(admin, [itemId])).get(itemId), token);
    changes.push({ added: [charge(accounts[1])] });
    assert.deepEqual(await syncCouple(admin, home.coupleId), { synced: 1, errors: [], paused: false });
  });
});

describe("after the token migration", () => {
  suite();

  test("signed-in users can't reach a token, or point a card at someone else's", async () => {
    const home = db.household();
    const { itemId, token, cards } = await linkBank(home);
    const holder = db.as(home.users[0]);

    for (const client of [holder, db.anon()]) {
      assert.equal((await client.from("plaid_tokens").select("*")).error?.code, "42501");
      const planted = await client.from("plaid_tokens").insert({ plaid_item_id: "x", access_token: "x" });
      assert.equal(planted.error?.code, "42501");
    }
    const [card] = await ok(holder.from("cards").select("*").eq("id", cards[0].id));
    assert.ok(!JSON.stringify(card).includes(token));

    const steal = await holder.from("cards").update({ plaid_item_id: "other" }).eq("id", cards[0].id);
    assert.equal(steal.error?.code, "42501");
    const plant = await holder.from("cards").insert({
      couple_id: home.coupleId, owner_id: home.users[0], plaid_item_id: "other",
      institution_name: "X", account_name: "X",
    });
    assert.equal(plant.error?.code, "42501");

    await deleteItemToken(admin, itemId);
    assert.equal((await readItemTokens(admin, [itemId])).size, 0);
  });
});
