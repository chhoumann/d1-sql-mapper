import { expect, test } from "vitest";
import { analyze } from "../src/analyze.ts";
import { Schema } from "../src/schema.ts";
import { printParamType, printRowType } from "../src/types.ts";
import { QUERIES, SCHEMA } from "./corpus.ts";

const schema = new Schema();
schema.migrate(SCHEMA);
schema.applyQueryLimits();

/** The inferred type, written as a function. */
function typeOf(sql: string): string {
  const result = analyze(sql, schema);
  if ("message" in result) throw new Error(`${result.message} at ${result.start}+${result.length}`);
  const params = result.params.map((p) => `${p.label}: ${printParamType(p.type)}`).join(", ");
  const row = result.columns.map((c) => `${c.name}: ${printRowType(c.type)}`).join(", ");
  return `(${params}) => ${row ? `{ ${row} }` : "never"}`;
}

test.each(QUERIES)("%s", (sql, type) => {
  expect(typeOf(sql)).toBe(type);
});

/** The text a problem points at, and its message. */
function problemOf(sql: string): [string, string] {
  const result = analyze(sql, schema);
  if (!("message" in result)) throw new Error("expected a problem");
  return [sql.slice(result.start, result.start + result.length), result.message];
}

test.each([
  ["SELECT titel FROM books", "titel", "no such column: titel"],
  ["SELECT title, b.titel FROM books b", "b.titel", "no such column: b.titel"],
  ["SELECT b.born, a.born FROM authors a, books b", "b.born", "no such column: b.born"],
  ["SELECT (SELECT born FROM authors), born FROM books", "born", "no such column: born"],
  ["SELECT id FROM authors, keyed", "id", "ambiguous column name: id"],
  ["SELECT title FROM boks", "boks", "no such table: boks"],
  ["SELECT title FORM books", "books", 'near "books": syntax error'],
  ["SELECT title FROM books WHERE", "WHERE", "incomplete input"],
  ["SELECT 'open FROM books", "'open FROM books", 'unrecognized token: "\'open FROM books"'],
  ["SELECT nope(title) FROM books", "nope(title)", "no such function: nope"],
  ["SELECT power(price, 2) FROM books", "power(price, 2)", "not authorized to use function: power"],
  ["SELECT title, abs(1, 2) FROM books", "abs(1, 2)", "wrong number of arguments to function abs()"],
  ["INSERT INTO books (titel) VALUES (1)", "titel", "table books has no column named titel"],
  ["UPDATE books SET titel = 1", "titel", "no such column: titel"],
  ['SELECT "titel" FROM books', '"titel"', "no such column: titel; use single quotes for a string"],
  ["SELECT 1 AS a, 2 AS a", "a", "two result columns are named a, and D1 keeps only the last; rename one with AS"],
  ["SELECT 1; SELECT 2", "SELECT 2", "a query file holds one statement"],
  ["SELECT 1; -- done", "-- done", "D1 refuses text after the final semicolon; move it above the statement"],
  ["-- nothing here\n", "", "this file holds no SQL statement"],
  ["BEGIN", "BEGIN", "not authorized"],
  ["SELECT 1_000 AS n", "1_000", 'this syntax is not supported yet: unrecognized token: "1_000"'],
])("%s", (sql, at, message) => {
  expect(problemOf(sql)).toEqual([at, message]);
});

test("D1's limit of 100 parameters applies", () => {
  expect(problemOf(`SELECT ${Array(101).fill("?").join()}`)[1]).toBe("too many SQL variables");
});

test("positions count UTF-16 units after other scripts, emoji and CRLF", () => {
  const sql = "/* \u00e9 \u{1F600} */\r\nSELECT '\u6f22\u{1F600}' AS \"\u{1F600}\",\r\n  titel FROM books";
  const result = analyze(sql, schema);
  expect(result).toMatchObject({ start: sql.indexOf("titel"), length: 5 });
});
