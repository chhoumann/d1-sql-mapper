import { expect } from "vitest";
import { analyze, type Analysis } from "../src/analyze.ts";
import type { Schema } from "../src/schema.ts";
import { ANY, BLOB, NUM, TEXT, printRowType, type SqlType } from "../src/types.ts";

export function analysisOf(sql: string, schema: Schema): Analysis {
  const result = analyze(sql, schema);
  if ("message" in result) throw new Error(`${sql}: ${result.message}`);
  return result;
}

function conforms(value: unknown, { kinds, nullable }: SqlType): boolean {
  if (value === null) return nullable;
  if (typeof value === "number") return (kinds & NUM) !== 0;
  if (typeof value === "string") return (kinds & TEXT) !== 0;
  return (kinds & BLOB) !== 0;
}

/** Fails when a returned value contradicts the type inferred for its column. */
export function expectConforming(sql: string, { columns }: Analysis, rows: readonly Record<string, unknown>[]): void {
  for (const row of rows) {
    expect(Object.keys(row), sql).toEqual(columns.map((c) => c.name));
    for (const { name, type } of columns) {
      if (!conforms(row[name], type)) expect.fail(`${sql}\n${name} is ${JSON.stringify(row[name])}, inferred as ${printRowType(type)}`);
    }
  }
}

/** Bindable values for a query: one set of plain values, and one with NULL wherever the type allows it. */
export function bindings({ params }: Analysis): (string | number | Uint8Array | null)[][] {
  const plain = params.map(({ type }) => (type.kinds === ANY || type.kinds & NUM ? 1 : type.kinds & TEXT ? "a" : new Uint8Array([1])));
  return [plain, params.map(({ type }, i) => (type.nullable ? null : plain[i]!))];
}

/** Rows that use NULL and edge values wherever the test schema lets them. */
export const SEED = `
  INSERT INTO authors VALUES (1, 'a', NULL), (2, '', 0), (3, 'c', 1);
  INSERT INTO books VALUES (NULL, 1, 'a', NULL, 0, NULL, 'soon', NULL), ('a', 1, 'b', 'xa', 1.5, x'', 5, '{"a":1,"b":null}'), ('b', 9, 'c', 'x', 2, x'01', '2026-01-01', '[1]');
  INSERT INTO backwards VALUES (NULL), (1);
  INSERT INTO keyed VALUES ('a'), ('z');
  INSERT INTO strict_keyed VALUES ('a', NULL), ('b', x'01');
  INSERT INTO computed (a) VALUES (1);
  INSERT INTO pages VALUES ('a page'), (NULL);
`;
