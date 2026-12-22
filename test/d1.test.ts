import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { analyze } from "../src/analyze.ts";
import { Schema } from "../src/schema.ts";
import { QUERIES, SCHEMA } from "./corpus.ts";
import { ROOT, temporaryDirectory } from "./project.ts";
import { analysisOf, bindings, expectConforming, SEED } from "./values.ts";

interface Statement {
  bind(...values: unknown[]): Statement;
  all(): Promise<{ results: Record<string, unknown>[] }>;
}
interface Platform {
  env: { DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown> } };
  dispose(): Promise<void>;
}

const schema = new Schema();
let platform: Platform;

/** Wrangler's own local D1 binding, with the test schema and rows in it. */
beforeAll(async () => {
  schema.migrate(SCHEMA);
  schema.applyQueryLimits();
  const wrangler = createRequire(join(ROOT, "example/package.json"))("wrangler") as { getPlatformProxy(options: object): Promise<Platform> };
  platform = await wrangler.getPlatformProxy({ configPath: join(ROOT, "example/wrangler.jsonc"), persist: { path: temporaryDirectory() } });
  const { DB } = platform.env;
  await DB.batch(`${SCHEMA}${SEED}`.split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => DB.prepare(sql)));
}, 60_000);
afterAll(() => platform?.dispose());

async function check(sql: string): Promise<void> {
  const analysis = analysisOf(sql, schema);
  for (const values of bindings(analysis)) {
    const outcome = await platform.env.DB.prepare(sql).bind(...values).all().catch((error: Error) => error);
    if (!(outcome instanceof Error)) expectConforming(sql, analysis, outcome.results);
    // The values can clash with a seeded row or not be JSON, but the statement itself is valid.
    else expect(outcome.message, sql).toMatch(/constraint|malformed JSON/i);
  }
}

const isWrite = ([sql]: readonly [string, string]) => /^(INSERT|UPDATE|DELETE)/.test(sql);

test("inferred types hold for what D1 returns", async () => {
  await Promise.all(QUERIES.filter((q) => !isWrite(q)).map(([sql]) => check(sql)));
  for (const [sql] of QUERIES.filter(isWrite)) await check(sql);
}, 60_000);

test("D1 takes named and repeated parameters by position", async () => {
  const { results } = await platform.env.DB.prepare("SELECT :a AS a, @b AS b, :a AS again, ?1 AS first").bind("x", "y").all();
  expect(results).toEqual([{ a: "x", b: "y", again: "x", first: "x" }]);
});

test.each([
  "SELECT power(2, 3) AS n",
  "SELECT 1 AS n; -- done",
  "-- nothing here",
  "BEGIN",
  `SELECT ${Array(101).fill("?").join()}`,
  `SELECT ${Array.from({ length: 101 }, (_, i) => `1 AS c${i}`).join()}`,
  Array(6).fill("SELECT 1 AS n").join(" UNION ALL "),
])("the mapper and D1 both refuse: %.40s", async (sql) => {
  expect(analyze(sql, schema)).toHaveProperty("message");
  await expect(platform.env.DB.prepare(sql).all()).rejects.toThrow();
});
