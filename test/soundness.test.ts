import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";
import { Schema } from "../src/schema.ts";
import { QUERIES, SCHEMA } from "./corpus.ts";
import { analysisOf, bindings, expectConforming, SEED } from "./values.ts";

type Row = Record<string, unknown>;

test.each([["empty tables", ""], ["awkward rows", SEED]])("inferred types hold on %s", (_, seed) => {
  const schema = new Schema();
  schema.migrate(SCHEMA);
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  db.exec(SCHEMA + seed);
  for (const [sql] of QUERIES) {
    const analysis = analysisOf(sql, schema);
    for (const values of bindings(analysis)) {
      db.exec("BEGIN");
      const named = Object.fromEntries(analysis.params.map((p, i) => [p.label, values[i]!]));
      try {
        const statement = db.prepare(sql);
        const rows = (/[:@]\w/.test(sql) ? statement.all(named) : statement.all(...values)) as Row[];
        expectConforming(sql, analysis, rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === Infinity ? null : v]))));
      } catch (error) {
        if ((error as { code?: string }).code !== "ERR_SQLITE_ERROR") throw error; // A constraint can still refuse the values.
      }
      db.exec("ROLLBACK");
    }
  }
});
