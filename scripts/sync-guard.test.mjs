// When a sync counts as unusual. The stop itself is tested in scripts/db/database.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { findUnusualChanges, UNUSUAL_COUNT } from "../src/lib/plaid/syncGuard.ts";
import { FakeDb } from "./fakeDb.mjs";

const scope = { coupleId: "home", accountToCard: new Map([["acct", "card"]]) };
const charges = (prefix, count, over = {}) =>
  Array.from({ length: count }, (_, i) => ({
    transaction_id: `${prefix}${i}`, account_id: "acct", amount: i + 1, date: "2026-10-01",
    pending: false, ...over,
  }));
function dbWith(txs, over = {}) {
  const db = new FakeDb();
  for (const t of txs) {
    db.tables.transactions.push({
      id: db.nextId("tx"), couple_id: "home", card_id: "card", plaid_transaction_id: t.transaction_id,
      amount: t.amount, date: t.date, is_pending: false, ...over,
    });
  }
  return db;
}
const check = (db, changes) =>
  findUnusualChanges(db, scope, { added: [], modified: [], removed: [], ...changes });
const N = UNUSUAL_COUNT;

test("deleting or repeating many settled charges is unusual; fewer is not", async () => {
  const db = dbWith(charges("a", N));
  assert.deepEqual(await check(db, { removed: charges("a", N) }), { deleted: N, repeated: 0 });
  assert.deepEqual(await check(db, { added: charges("b", N) }), { deleted: 0, repeated: N });
  assert.equal(await check(db, { removed: charges("a", N - 1) }), null);
  assert.equal(await check(db, { added: charges("b", N - 1) }), null);
});

test("ordinary large syncs are fine", async () => {
  const held = charges("a", N * 2);
  const db = dbWith(held);
  const cases = {
    "first download": [new FakeDb(), { added: held }],
    "updates of saved charges": [db, { modified: held }],
    "older history arriving": [db, { added: charges("b", N * 2, { date: "2026-01-01" }) }],
    "charges linked to the row they replace": [db, {
      added: held.map((t) => ({ ...t, transaction_id: `new-${t.transaction_id}`, pending_transaction_id: t.transaction_id })),
      removed: held,
    }],
    "pending charges going away": [dbWith(held, { is_pending: true }), { removed: held }],
    "removals of charges we never saved": [db, { removed: charges("zzz", N * 2) }],
    "accounts the app doesn't follow": [db, { added: charges("b", N * 2, { account_id: "other" }) }],
  };
  for (const [name, [database, changes]] of Object.entries(cases)) {
    assert.equal(await check(database, changes), null, name);
  }
});

test("one saved charge explains only one look-alike", async () => {
  const db = dbWith(charges("a", 1));
  assert.equal(await check(db, { added: charges("b", N * 2, { amount: 1 }) }), null);
});
