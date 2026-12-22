import { cpSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { at, Project, ROOT, run, TSC } from "./project.ts";

const QUERY = "src/queries/query.sql";
const CALLER = "src/caller.ts";
const caller = (...lines: string[]) =>
  ['import type { RowOf } from "d1-sql-mapper";', 'import { all } from "d1-sql-mapper";', 'import query from "./queries/query.sql";', "declare const db: D1Database;", ...lines, ""].join("\n");

test.concurrent("the compiler is the pinned one", async () => {
  expect((await run(TSC, ["--version"], ROOT)).text).toBe("Version 7.1.2");
});

test.concurrent("the example type-checks", async () => {
  expect(await new Project().tsc()).toEqual({ exit: 0, text: "" });
});

test.concurrent("callers get exact parameter and row types", async () => {
  const text = caller(
    "type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;",
    "const row: Same<RowOf<typeof query>, { isbn: string; subtitle: string | null; born: number | null }> = true;",
    'const rows: { isbn: string; subtitle: string | null; born: number | null }[] = await all(db, query, "a", null);',
    "const sql: string = query;",
    "export { row, rows, sql };",
  );
  const sql = "SELECT isbn, subtitle, born FROM books LEFT JOIN authors ON id = author_id WHERE isbn = :isbn AND (:born IS NULL OR born = :born)";
  expect(await new Project({ [QUERY]: sql, [CALLER]: text }).tsc()).toEqual({ exit: 0, text: "" });
});

test.concurrent("wrong callers fail at the caller", async () => {
  const text = caller(
    'await all(db, query, "one");',
    "await all(db, query);",
    "await all(db, query, null);",
    "await all(db, query, 1, 2);",
    "const [row] = await all(db, query, 1);",
    "row!.subtitle.length;",
    "row!.titel;",
    'await all(db, "SELECT 1");',
    "export {};",
  );
  const { exit, text: output } = await new Project({ [QUERY]: "SELECT title, subtitle FROM books WHERE author_id = ?", [CALLER]: text }).tsc();
  const errors = output.split("\n").filter((line) => line.startsWith("src/")).map((line) => /^src\/caller\.ts(\(\d+,\d+\)): error (TS\d+)/.exec(line)!.slice(1));
  expect(exit).toBe(2);
  expect(errors).toEqual([
    [at(text, '"one"'), "TS2345"],
    [at(text, "all(db, query);"), "TS2345"],
    [at(text, "null);"), "TS2345"],
    [at(text, "1, 2);"), "TS2345"],
    [at(text, "row!.subtitle"), "TS2531"],
    [at(text, "titel"), "TS2551"],
    [at(text, '"SELECT 1"'), "TS2345"],
  ]);
});

test.concurrent("a query nothing imports is checked, and its error lands on the right column", async () => {
  const sql = "-- \u00e9\u{1F600}\r\nSELECT '\u6f22\u{1F600}' AS \"\u{1F600}\",\r\n  titel\r\n  FROM books\r\n";
  const { exit, text } = await new Project({ [QUERY]: sql }).tsc();
  expect({ exit, text }).toEqual({ exit: 2, text: `${QUERY}(3,3): error d1-sql1: no such column: titel` });
});

test.concurrent("a migration that fails is reported at its statement", async () => {
  const migration = "CREATE TABLE extra (id INTEGER);\n\nALTER TABLE lones ADD COLUMN note TEXT;\n";
  const { text } = await new Project({ "migrations/0003_note.sql": migration }).tsc();
  expect(text).toBe(`migrations/0003_note.sql${at(migration, "lones")}: error d1-sql1: no such table: lones`);
});

test.concurrent("migrations run in Wrangler's order", async () => {
  const project = new Project({ "migrations/10_b.sql": "ALTER TABLE late RENAME COLUMN a TO b;", "migrations/9_a.sql": "CREATE TABLE late (a TEXT NOT NULL);", [QUERY]: "SELECT b FROM late" });
  expect(await project.tsc()).toEqual({ exit: 0, text: "" });
});

test.concurrent("a missing migrations directory is reported in tsconfig.json", async () => {
  const { exit, text } = await new Project({}, { contentMappers: [{ package: "d1-sql-mapper", options: { migrations: "db" } }] }).tsc();
  expect(exit).toBe(2);
  expect(text).toMatch(/^tsconfig\.json\(\d+,\d+\): error d1-sql4: ENOENT/);
});

test.concurrent("a migration cannot write files while types are checked", async () => {
  const { text } = await new Project({ "migrations/0003_attach.sql": "ATTACH 'stolen.db' AS other;" }).tsc();
  expect(text).toBe("migrations/0003_attach.sql(1,1): error d1-sql1: too many attached databases - max 0");
});

test.concurrent.each(["--incremental", "--build"])("%s agrees with a fresh compiler after every migration change", async (mode) => {
  const project = new Project({ [QUERY]: "SELECT reader FROM loans", [CALLER]: caller("export const n: string = (await all(db, query))[0]!.reader;") }, { compilerOptions: { incremental: true, tsBuildInfoFile: "cache.tsbuildinfo" } });
  const original = "CREATE TABLE loans (id INTEGER PRIMARY KEY, isbn TEXT NOT NULL, reader TEXT NOT NULL, due TEXT NOT NULL, returned TEXT);\n";
  const seen: (number | null)[] = [];
  for (const [path, sql] of [
    ["migrations/0002_loans.sql", original],
    ["migrations/0002_loans.sql", original.replace("reader TEXT", "reader INTEGER")],
    ["migrations/0002_loans.sql", original],
    ["migrations/0009_new.sql", "ALTER TABLE loans RENAME COLUMN reader TO member;"],
    ["migrations/0009_new.sql", "SELECT 1;"],
  ] as const) {
    project.write(path, sql);
    const cached = await (mode === "--build" ? project.tsc("--build") : project.tsc());
    const fresh = await project.tsc("--incremental", "false", "--tsBuildInfoFile", "null");
    expect(cached).toEqual(fresh);
    seen.push(cached.exit);
  }
  expect(seen).toEqual([0, 2, 0, 2, 0]);
});

test.concurrent("a changed mapper bundle invalidates --incremental results", async () => {
  const project = new Project({ [QUERY]: "SELECT title FROM books", [CALLER]: caller("export const t: string = (await all(db, query))[0]!.title;") }, { linkMapper: false, compilerOptions: { incremental: true, tsBuildInfoFile: "cache.tsbuildinfo" } });
  for (const path of ["package.json", "dist"]) cpSync(join(ROOT, path), project.path(`node_modules/d1-sql-mapper/${path}`), { recursive: true });
  const { readFile } = await import("node:fs/promises");
  const bundle = await readFile(project.path("node_modules/d1-sql-mapper/dist/mapper.js"), "utf8");
  expect((await project.tsc()).exit).toBe(0);
  const changed = bundle.replace(/\?\s*"string"\s*:\s*""/, '? "Date" : ""');
  expect(changed, "the cache-invalidation mutant must change the bundle").not.toBe(bundle);
  project.write("node_modules/d1-sql-mapper/dist/mapper.js", changed);
  expect(await run(process.execPath, ["--check", project.path("node_modules/d1-sql-mapper/dist/mapper.js")], project.directory)).toEqual({ exit: 0, text: "" });
  expect((await project.tsc()).text).toMatch(/^src\/caller\.ts\(5,14\): error TS2322/m);
  project.write("node_modules/d1-sql-mapper/dist/mapper.js", bundle);
  expect((await project.tsc()).exit).toBe(0);
});
