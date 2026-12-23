import assert from "node:assert/strict";

// ── In-memory stand-in for the Supabase client ───────────────────────────────
// Mirrors the production behaviours that matter here:
//   • deleting a transaction cascades to its splits (ON DELETE CASCADE)
//   • plaid_transaction_id is unique
//   • selects are capped at 1000 rows (PostgREST default max-rows)
//   • transaction_splits has no UPDATE policy, so any update on it is a bug
export class FakeDb {
  constructor() {
    this.tables = { transactions: [], transaction_splits: [] };
    this.seq = 0;
  }
  nextId(prefix) {
    return `${prefix}-${++this.seq}`;
  }
  from(table) {
    return new Query(this, table);
  }
}

class Query {
  constructor(db, table) {
    this.db = db;
    this.table = table;
    this.filters = [];
    this.op = "select";
  }
  select() { return this; }
  eq(col, val) { this.filters.push((r) => r[col] === val); return this; }
  in(col, vals) { this.filters.push((r) => vals.includes(r[col])); return this; }
  gte(col, val) { this.filters.push((r) => r[col] >= val); return this; }
  lte(col, val) { this.filters.push((r) => r[col] <= val); return this; }
  lt(col, val) { this.filters.push((r) => r[col] < val); return this; }
  order() { return this; }
  range(from, to) { this.window = [from, to + 1]; return this; }
  insert(rows) { this.op = "insert"; this.payload = rows; return this; }
  upsert(rows, opts) { this.op = "upsert"; this.payload = rows; this.opts = opts; return this; }
  update(obj) { this.op = "update"; this.payload = obj; return this; }
  delete() { this.op = "delete"; return this; }
  then(resolve, reject) {
    try { resolve(this.exec()); } catch (e) { reject(e); }
  }

  matches() {
    return this.db.tables[this.table].filter((r) => this.filters.every((f) => f(r)));
  }

  uniqueViolation(col, value, exceptId) {
    return (
      this.table === "transactions" &&
      col === "plaid_transaction_id" &&
      this.db.tables.transactions.some((r) => r.plaid_transaction_id === value && r.id !== exceptId)
    );
  }

  insertRow(row) {
    const rows = this.db.tables[this.table];
    const defaults =
      this.table === "transactions"
        ? { category_id: null, category_manually_set: false, is_transfer: false, note: null }
        : {};
    const full = { id: this.db.nextId(this.table === "transactions" ? "tx" : "split"), ...defaults, ...row };
    rows.push(full);
    return full;
  }

  exec() {
    const rows = this.db.tables[this.table];

    if (this.op === "select") {
      return { data: this.matches().slice(...(this.window ?? [0])).slice(0, 1000).map((r) => ({ ...r })), error: null };
    }

    if (this.op === "insert") {
      for (const row of [].concat(this.payload)) {
        if (this.uniqueViolation("plaid_transaction_id", row.plaid_transaction_id)) {
          return { data: null, error: { code: "23505", message: "duplicate plaid_transaction_id" } };
        }
        this.insertRow(row);
      }
      return { data: null, error: null };
    }

    if (this.op === "upsert") {
      const col = this.opts.onConflict;
      const seen = new Set();
      for (const row of [].concat(this.payload)) {
        assert.ok(!seen.has(row[col]), "duplicate conflict key inside one upsert batch");
        seen.add(row[col]);
        const found = rows.find((r) => r[col] === row[col]);
        if (found) Object.assign(found, row);
        else this.insertRow(row);
      }
      return { data: null, error: null };
    }

    if (this.op === "update") {
      assert.notEqual(this.table, "transaction_splits", "transaction_splits has no UPDATE policy");
      const targets = this.matches();
      if ("plaid_transaction_id" in this.payload) {
        for (const t of targets) {
          if (this.uniqueViolation("plaid_transaction_id", this.payload.plaid_transaction_id, t.id)) {
            return { data: null, error: { code: "23505", message: "duplicate plaid_transaction_id" } };
          }
        }
      }
      for (const t of targets) Object.assign(t, this.payload);
      return { data: null, error: null };
    }

    if (this.op === "delete") {
      const doomed = new Set(this.matches().map((r) => r.id));
      this.db.tables[this.table] = rows.filter((r) => !doomed.has(r.id));
      if (this.table === "transactions") {
        this.db.tables.transaction_splits = this.db.tables.transaction_splits.filter(
          (s) => !doomed.has(s.transaction_id)
        );
      }
      return { data: null, error: null };
    }
    throw new Error(`unsupported op ${this.op}`);
  }
}
