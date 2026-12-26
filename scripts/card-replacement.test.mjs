// Tests for following an account when its card is replaced. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import {
  findReplacements,
  matchRepeats,
  reconcileChanges,
  unlinkedCreditAccounts,
} from "../src/lib/plaid/cardReplacement.ts";
import { applySyncChanges } from "../src/lib/plaid/applySyncChanges.ts";
import { planItems } from "../src/lib/plaid/syncScope.ts";
import { FakeDb } from "./fakeDb.mjs";

const card = (over = {}) => ({
  id: "card-1", plaid_account_id: "old", account_name: "Rewards Card", last_four: "1111",
  account_type: "credit card", plaid_previous_account_ids: [], plaid_replaced_at: null, ...over,
});
const acct = (over = {}) => ({
  account_id: "new", name: "Rewards Card", official_name: null, mask: "2222",
  type: "credit", subtype: "credit card", ...over,
});
const tx = (id, over = {}) => ({
  transaction_id: id, pending_transaction_id: null, account_id: "new", merchant_name: "Cafe",
  amount: 5, date: "2026-12-10", pending: false, ...over,
});
const none = { added: [], modified: [], removed: [] };
const ids = (m) => [...m].map(([c, a]) => [c, a.account_id]);

test("a vanished card is matched to the new account with the same name", () => {
  assert.deepEqual(ids(findReplacements([card()], [acct()])), [["card-1", "new"]]);
});
test("card numbers inside the name don't prevent the match", () => {
  const found = findReplacements([card({ account_name: "Rewards Card 1111" })], [acct({ name: "Rewards Card 2222" })]);
  assert.deepEqual(ids(found), [["card-1", "new"]]);
});
test("nothing is guessed when unsure", () => {
  const no = (cards, live) => assert.equal(findReplacements(cards, live).size, 0);
  no([card()], [acct({ account_id: "old" }), acct()]); // old card still open: a second card
  no([card()], [acct({ name: "Other Card" })]); // e.g. one the user removed from the app
  no([card()], [acct(), acct({ account_id: "new-2", mask: "3333" })]); // two candidates
  no([card(), card({ id: "card-2", plaid_account_id: "old-2" })], [acct()]); // two missing cards
  no([card({ account_type: "checking" })], [acct({ type: "depository" })]);
  no([card()], []);
});
test("several cards replaced at once are told apart by name", () => {
  const found = findReplacements(
    [card(), card({ id: "card-2", plaid_account_id: "old-2", account_name: "Travel" })],
    [acct({ account_id: "t", name: "Travel" }), acct()]
  );
  assert.deepEqual(ids(found), [["card-1", "new"], ["card-2", "t"]]);
});
test("current and previous accounts are never offered as the new card", () => {
  const cards = [card({ plaid_account_id: "new", plaid_previous_account_ids: ["old"] })];
  const live = [acct(), acct({ account_id: "old" }), acct({ account_id: "x" })];
  assert.deepEqual(unlinkedCreditAccounts(cards, live).map((a) => a.account_id), ["x"]);
});

// ── Reconciling and applying, as syncCouple does ─────────────────────────────
function seed(db, over) {
  const row = {
    id: db.nextId("tx"), couple_id: "c", card_id: "card-1", category_id: null, merchant_name: "Cafe",
    amount: 5, date: "2026-12-10", is_pending: false, is_transfer: false,
    category_manually_set: false, note: null, created_at: "2026-12-11T00:00:00Z",
    updated_at: "2026-12-11T00:00:00Z", ...over,
  };
  db.tables.transactions.push(row);
  return row;
}
async function sync(db, { cards = [card()], replacements = new Map([["card-1", acct()]]), live = ["new"], incremental = none, full = null }) {
  const changes = await reconcileChanges(db, {
    coupleId: "c", cards, replacements, liveAccountIds: live && new Set(live), incremental, full,
  });
  const accountToCard = new Map(cards.flatMap((c) =>
    [c.plaid_account_id, ...(c.plaid_previous_account_ids ?? [])].map((id) => [id, c.id])));
  for (const [cardId, a] of replacements) accountToCard.set(a.account_id, cardId);
  await applySyncChanges(db, { coupleId: "c", accountToCard, categorize: () => "auto" }, changes);
}
const rowsOf = (db) => db.tables.transactions.map((r) => [r.plaid_transaction_id, r.card_id]).sort();

test("new-card charges already saved without a card are filed, keeping the chosen category", async () => {
  const db = new FakeDb();
  seed(db, { plaid_transaction_id: "n1", card_id: null, category_id: "mine", category_manually_set: true });
  await sync(db, { full: { ...none, added: [tx("n1"), tx("n2", { merchant_name: "Shop" })] } });
  assert.deepEqual(rowsOf(db), [["n1", "card-1"], ["n2", "card-1"]]);
  assert.equal(db.tables.transactions[0].category_id, "mine");
});

test("history re-sent under the new id updates the old rows and keeps edits", async () => {
  const db = new FakeDb();
  const row = seed(db, { plaid_transaction_id: "o1", category_id: "mine", category_manually_set: true, note: "hi" });
  db.tables.transaction_splits.push({ id: "s", transaction_id: row.id, category_id: "x", amount: 5 });
  // The bank lists both copies; only one may remain.
  await sync(db, { full: { ...none, added: [tx("o1", { account_id: "old" }), tx("n1")] } });
  assert.deepEqual(rowsOf(db), [["n1", "card-1"]]);
  const kept = db.tables.transactions[0];
  assert.deepEqual([kept.id, kept.category_id, kept.note], [row.id, "mine", "hi"]);
  assert.equal(db.tables.transaction_splits.length, 1);
});

test("identical same-day charges are paired one to one", async () => {
  const db = new FakeDb();
  seed(db, { plaid_transaction_id: "o1" });
  await sync(db, { full: { ...none, added: [tx("n1"), tx("n2")] } });
  assert.deepEqual(rowsOf(db), [["n1", "card-1"], ["n2", "card-1"]]);
});

test("retiring the old account keeps posted history but drops dead pending charges", async () => {
  const db = new FakeDb();
  seed(db, { plaid_transaction_id: "posted" });
  seed(db, { plaid_transaction_id: "pending", is_pending: true });
  const removed = ["posted", "pending"].map((id) => ({ transaction_id: id, account_id: "old" }));
  await sync(db, { replacements: new Map(), live: [], incremental: { ...none, removed } });
  assert.deepEqual(rowsOf(db), [["posted", "card-1"]]);
});

test("removals on an account that is still open are applied", async () => {
  const db = new FakeDb();
  seed(db, { plaid_transaction_id: "o1" });
  await sync(db, {
    replacements: new Map(), live: ["old"],
    incremental: { ...none, removed: [{ transaction_id: "o1", account_id: "old" }] },
  });
  assert.deepEqual(rowsOf(db), []);
});

test("a pending charge on the old card is replaced by its settled version on the new one", async () => {
  const db = new FakeDb();
  const row = seed(db, { plaid_transaction_id: "p", is_pending: true, category_id: "mine", category_manually_set: true });
  await sync(db, { full: { ...none, added: [tx("n1", { date: "2026-12-12" })] } });
  assert.deepEqual(rowsOf(db), [["n1", "card-1"]]);
  assert.equal(db.tables.transactions[0].id, row.id);
  assert.equal(db.tables.transactions[0].category_id, "mine");
});

test("after the switch: late re-sent history is recognised, new identical purchases are not merged", async () => {
  const db = new FakeDb();
  const cards = [card({ plaid_account_id: "new", plaid_previous_account_ids: ["old"], plaid_replaced_at: "2026-12-15T12:00:00Z" })];
  seed(db, { plaid_transaction_id: "o1" });
  seed(db, { plaid_transaction_id: "a", date: "2026-12-20", created_at: "2026-12-20T00:00:00Z" });
  await sync(db, {
    cards, replacements: new Map(),
    incremental: { ...none, added: [tx("n1"), tx("b", { date: "2026-12-20" }), tx("late", { account_id: "old", merchant_name: "Gym" })] },
  });
  assert.deepEqual(rowsOf(db), [["a", "card-1"], ["b", "card-1"], ["late", "card-1"], ["n1", "card-1"]]);
});

test("a card that was never replaced passes changes through untouched", async () => {
  const incremental = { added: [tx("n1")], modified: [tx("n2")], removed: [{ transaction_id: "r", account_id: "new" }] };
  const out = await reconcileChanges(new FakeDb(), {
    coupleId: "c", cards: [card({ plaid_account_id: "new", plaid_previous_account_ids: undefined })],
    replacements: new Map(), liveAccountIds: null, incremental, full: null,
  });
  assert.deepEqual(out, { ...incremental, removed: [{ transaction_id: "r" }] });
});

test("a replaced card's old account id still maps to it", () => {
  const { accountToCard } = planItems([{
    ...card({ plaid_account_id: "new", plaid_previous_account_ids: ["old"] }),
    plaid_item_id: "i", plaid_access_token: "t",
  }]).get("i");
  assert.deepEqual([accountToCard.get("new"), accountToCard.get("old")], ["card-1", "card-1"]);
});

test("switching cards leaves the categories of everything already saved alone", async () => {
  const db = new FakeDb();
  const other = card({ id: "card-2", plaid_account_id: "checking", account_type: "checking" });
  seed(db, { plaid_transaction_id: "c1", card_id: "card-2", category_id: "kept" });
  seed(db, { plaid_transaction_id: "o1", category_id: "kept" });
  await sync(db, {
    cards: [card(), other], live: ["new", "checking"],
    full: { ...none, added: [tx("c1", { account_id: "checking" }), tx("n1")] },
  });
  assert.deepEqual(rowsOf(db), [["c1", "card-2"], ["n1", "card-1"]]);
  assert.deepEqual(db.tables.transactions.map((r) => r.category_id), ["kept", "kept"]);
});

const heldRow = (id, merchant_name, over = {}) => ({ plaid_transaction_id: id, merchant_name, amount: "5.00", date: "2026-12-10", ...over });
const matched = (txs, held) => Object.fromEntries(matchRepeats(txs, held));

test("a re-sent charge is recognised when the bank changed the merchant name", async () => {
  const db = new FakeDb();
  seed(db, { plaid_transaction_id: "o1", merchant_name: "Corner Bakery", category_id: "mine", category_manually_set: true });
  await sync(db, { full: { ...none, added: [tx("n1", { merchant_name: "Corner Bakery Cooperative" })] } });
  assert.deepEqual(rowsOf(db), [["n1", "card-1"]]);
  assert.equal(db.tables.transactions[0].category_id, "mine");
});
test("same-day, same-price charges pair by closest name", () => {
  assert.deepEqual(
    matched([tx("n1", { merchant_name: "Shop Inc" }), tx("n2", { merchant_name: "Cafe" })], [heldRow("oC", "Cafe"), heldRow("oS", "Shop")]),
    { n1: "oS", n2: "oC" }
  );
});
test("unrelated names pair only when the history was clearly sent again", () => {
  const odd = tx("n1", { merchant_name: "Pizza Place" });
  assert.deepEqual(matched([odd], [heldRow("o1", "DoorDash")]), {});
  assert.deepEqual(
    matched([odd, tx("n2", { date: "2026-12-09" })], [heldRow("o1", "DoorDash"), heldRow("o2", "Cafe", { date: "2026-12-09" })]),
    { n1: "o1", n2: "o2" }
  );
});
test("a late charge resembling one the switch already matched stays separate", async () => {
  const db = new FakeDb();
  const cards = [card({ plaid_account_id: "new", plaid_previous_account_ids: ["old"], plaid_replaced_at: "2026-12-15T12:00:00Z" })];
  seed(db, { plaid_transaction_id: "n0", updated_at: "2026-12-15T11:59:50Z" });
  await sync(db, { cards, replacements: new Map(), incremental: { ...none, added: [tx("n1")] } });
  assert.deepEqual(rowsOf(db), [["n0", "card-1"], ["n1", "card-1"]]);
});
test("charges skipped before the switch are all saved by it", async () => {
  const db = new FakeDb();
  const added = [tx("n1"), tx("n2", { date: "2026-12-11" })];
  await sync(db, { replacements: new Map(), incremental: { ...none, added } });
  assert.deepEqual(rowsOf(db), []);
  await sync(db, { full: { ...none, added } });
  assert.deepEqual(rowsOf(db), [["n1", "card-1"], ["n2", "card-1"]]);
});
