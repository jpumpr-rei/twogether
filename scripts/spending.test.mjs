// Tests for the shared spending rules behind budgets, the dashboard and AI insights.
import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchAllRows, spendByCategory, splitPortion, toSpendPoints, totalCategorized,
} from "../src/lib/spending.ts";
import { toLines } from "../src/lib/ai/tools.ts";
import { FakeDb } from "./fakeDb.mjs";

const tx = (over = {}) => ({ date: "2026-05-01", amount: 10, category_id: "food", is_transfer: false, splits: [], ...over });

for (const count of [0, 999, 1000, 2500]) {
  test(`all ${count} rows are read despite the 1000-row cap`, async () => {
    const db = new FakeDb();
    for (let i = 0; i < count; i++) db.tables.transactions.push({ id: `t${i}`, couple_id: "c", amount: 1 });
    const rows = await fetchAllRows(() => db.from("transactions").select("*").eq("couple_id", "c"));
    assert.equal(rows.length, count);
    assert.equal(new Set(rows.map((r) => r.id)).size, count);
  });
}

test("a failed read throws instead of returning a partial total", async () => {
  const broken = { order: () => broken, range: async () => ({ data: null, error: { message: "timeout" } }) };
  await assert.rejects(fetchAllRows(() => broken), /timeout/);
});

test("split portions count toward their own categories", () => {
  const points = toSpendPoints([tx({ amount: 50, category_id: null, splits: [{ category_id: "food", amount: 30 }, { category_id: "gas", amount: 20 }] })]);
  assert.deepEqual(spendByCategory(points), { food: 30, gas: 20 });
});

test("refunds reduce spending, split or not", () => {
  const refund = tx({ amount: -50, category_id: null, splits: [{ category_id: "food", amount: 30 }, { category_id: "gas", amount: 20 }] });
  assert.deepEqual(spendByCategory(toSpendPoints([tx({ amount: 40 }), tx({ amount: -5 }), refund])), { food: 5, gas: -20 });
  assert.equal(splitPortion(-50, 30), -30);
});

test("card payments and transfers aren't spending unless given a category", () => {
  const points = toSpendPoints([tx({ is_transfer: true, category_id: null, amount: 900 }), tx({ is_transfer: true })]);
  assert.deepEqual(points.map((p) => p.amount), [10]);
});

test("budget totals leave out uncategorized amounts", () => {
  assert.equal(totalCategorized(toSpendPoints([tx(), tx({ category_id: null, amount: 99 })])), 10);
});

test("the AI assistant and the screens agree on what counts", () => {
  const txs = [
    tx(), tx({ amount: -4 }), tx({ category_id: null }), tx({ category_id: null, is_transfer: true, amount: 500 }),
    tx({ amount: -9, category_id: null, splits: [{ category_id: "a", amount: 4 }, { category_id: "b", amount: 5 }] }),
  ];
  assert.deepEqual(toSpendPoints(txs).map((p) => p.amount), toLines(txs).map((l) => l.amount));
});
