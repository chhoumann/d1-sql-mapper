import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { FUNCTIONS, isAggregate } from "../src/functions.ts";
import { Schema } from "../src/schema.ts";
import { analysisOf, expectConforming } from "./values.ts";

type Row = Record<string, unknown>;

const VALUES = `
  CREATE TABLE v (n INTEGER NOT NULL, i INTEGER, r REAL NOT NULL, t TEXT NOT NULL, s TEXT, b BLOB NOT NULL, c BLOB);
  INSERT INTO v VALUES
    (0, NULL, 0.0, '', NULL, x'', NULL),
    (1, 0, -1.5, 'abc', '', x'00ff', x''),
    (-5, 7, 2.5, '12', '$.a', x'7b7d', x'41'),
    (3, 1, 100.0, '{"a":null,"b":[1,"x"]}', '$.b', x'41', x'42'),
    (9007199254740991, 2, 1e300, '2024-02-30', '%Y', x'ff', x'ff'),
    (2, 3, 0.5, '[1,2.5,"x"]', '$[0]', x'31', x'32');
`;
const COLUMNS = ["n", "i", "r", "t", "s", "b", "c"];
const pairs = COLUMNS.flatMap((a) => COLUMNS.map((b) => [a, b]));

/** Checks expressions row by row, because one row can make SQLite raise an error that another does not. */
function checkExpressions(expressions: readonly string[]): number {
  const schema = new Schema();
  schema.migrate(VALUES);
  const db = new DatabaseSync(":memory:");
  db.exec(VALUES);
  let checked = 0;
  for (const expression of expressions) {
    for (const from of ["FROM v WHERE rowid = ?1", "FROM v WHERE rowid = ?1 GROUP BY n"]) {
      const sql = `SELECT ${expression} AS x ${from}`;
      if (schema.errorOf(sql) !== undefined) continue;
      const analysis = analysisOf(sql, schema);
      const statement = db.prepare(sql);
      for (let row = 0; row <= 6; row++) {
        let rows: Row[];
        try {
          rows = statement.all(row) as Row[];
        } catch {
          continue;
        }
        expectConforming(sql, analysis, rows);
        checked += rows.length;
      }
    }
  }
  return checked;
}

test("every function D1 allows returns what its type says", () => {
  const callable = [...FUNCTIONS.keys()].filter((name) => /^[a-z]\w*$/.test(name));
  const calls = callable.flatMap((name) => {
    const args = ["", ...COLUMNS, ...pairs.map((p) => p.join()), ...pairs.map(([a, b]) => `${a}, ${b}, n`), ...pairs.map(([a, b]) => `${a}, '$.a', ${b}`), "'now'", "'%Y', 'now'", "'%Q', 'now'", "'2024-01-01', '+1 day'"];
    return args.flatMap((list) => {
      const call = `${name}(${list})`;
      return isAggregate(name, list ? list.split(",").length : 0) ? [call, `${call} FILTER (WHERE n > 0)`, `${call} OVER ()`, `${call} OVER (ROWS 1 PRECEDING EXCLUDE CURRENT ROW)`] : [call, `${call} OVER ()`];
    });
  });
  expect(checkExpressions(calls)).toBeGreaterThan(50_000);
});

test("every operator returns what its type says", () => {
  const binary = ["+", "-", "*", "/", "%", "&", "|", "<<", ">>", "||", "=", "<>", "<", ">=", "IS", "IS NOT", "IS DISTINCT FROM", "LIKE", "NOT LIKE", "GLOB", "AND", "OR", "->", "->>"];
  const expressions = [
    ...pairs.flatMap(([a, b]) => binary.map((op) => `${a} ${op} ${b}`)),
    ...pairs.flatMap(([a, b]) => [`${a} IN (${b}, 1)`, `${a} NOT IN ()`, `${a} IN (SELECT ${b} FROM v)`, `${a} BETWEEN ${b} AND 5`, `CASE WHEN ${a} IS NULL THEN ${b} ELSE ${a} END`, `CASE WHEN ${a} > 1 THEN ${a} END`, `iif(${a} IS NOT NULL AND ${b} = ${b}, ${a} || ${b}, 'none')`, `coalesce(${a}, ${b})`, `(SELECT ${a} WHERE ${b})`, `(SELECT max(${a}) FROM v WHERE ${b})`]),
    ...COLUMNS.flatMap((a) => [`-${a}`, `+${a}`, `~${a}`, `NOT ${a}`, `${a} IS NULL`, `${a} NOTNULL`, `${a} / 2`, `${a} / 0`, `${a} % 0.5`, `${a} COLLATE nocase`, `EXISTS (SELECT ${a})`]),
    ...COLUMNS.flatMap((a) => ["TEXT", "INTEGER", "REAL", "NUMERIC", "BLOB", "DATETIME"].map((type) => `CAST(${a} AS ${type})`)),
  ];
  expect(checkExpressions(expressions)).toBeGreaterThan(10_000);
});
