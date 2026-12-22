import { spawn } from "node:child_process";
import { renameSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { Project, TSC } from "./project.ts";

const QUERY = "src/queries/query.sql";
const FILES = {
  [QUERY]: "SELECT reader FROM loans",
  "src/caller.ts": 'import { all } from "d1-sql-mapper";\nimport query from "./queries/query.sql";\nexport const readers = async (db: D1Database): Promise<string[]> => (await all(db, query)).map((row) => row.reader);\n',
};
const LOANS = "CREATE TABLE loans (id INTEGER PRIMARY KEY, isbn TEXT NOT NULL, reader TEXT NOT NULL, due TEXT NOT NULL, returned TEXT);\n";
const isBad = (errors: string[]) => errors.length > 0;
const isGood = (errors: string[]) => errors.length === 0;
const errorsIn = (text: string) => text.split("\n").filter((line) => line.includes("error"));

/** One `tsc --watch` process that is never restarted. */
class Watcher implements AsyncDisposable {
  #output = "";
  readonly #child;

  constructor(directory: string) {
    this.#child = spawn(TSC, ["--watch", "--pretty", "false", "--runExternalCode"], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
    this.#child.stdout.on("data", (chunk) => (this.#output += chunk));
    this.#child.stderr.on("data", (chunk) => (this.#output += chunk));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    const exited = new Promise((done) => this.#child.once("exit", done));
    if (this.#child.kill()) await exited;
  }

  change(edit: () => void): void {
    this.#output = "";
    edit();
  }

  /** The errors of the latest build, once `isDone` accepts them or the time is up. */
  async errors(isDone: (errors: string[]) => boolean, timeout = 10_000): Promise<string[]> {
    for (const end = Date.now() + timeout; ; await sleep(20)) {
      const builds = this.#output.split(/^.*(?:Starting compilation in watch mode|Starting incremental compilation)\.\.\.$/m);
      const latest = builds.at(-1)!;
      const errors = errorsIn(latest.split(/^.*Found \d+ errors?\./m)[0]!);
      const finished = /Found \d+ errors?\./.test(latest);
      if (finished && isDone(errors)) return errors;
      if (Date.now() > end) throw new Error(`The watcher did not complete the expected build: ${this.#output}`);
    }
  }
}

test.concurrent.each([
  ["plain", {}],
  ["incremental", { incremental: true, tsBuildInfoFile: "cache.tsbuildinfo" }],
  ["not isolated", { isolatedModules: false }],
])("one watcher follows every migration change (%s)", async (_, compilerOptions) => {
  const project = new Project({ ...FILES, "migrations/0002_loans.sql": LOANS }, { compilerOptions });
  await using watcher = new Watcher(project.directory);
  const added = "migrations/0009_new.sql";
  expect(await watcher.errors(isGood)).toEqual([]);
  await sleep(300); // The watcher starts listening just after it reports.

  const steps: [string, () => void, (errors: string[]) => boolean][] = [
    ["a new migration renames a column", () => project.write(added, "ALTER TABLE loans RENAME COLUMN reader TO member;"), isBad],
    ["the new migration is edited", () => project.write(added, "CREATE INDEX by_due ON loans (due);"), isGood],
    ["the new migration changes a type", () => project.write(added, "ALTER TABLE loans DROP COLUMN reader; ALTER TABLE loans ADD COLUMN reader INTEGER NOT NULL DEFAULT 0;"), isBad],
    ["the new migration is renamed", () => renameSync(project.path(added), project.path("migrations/0010_renamed.sql")), isBad],
    ["the new migration is restored", () => renameSync(project.path("migrations/0010_renamed.sql"), project.path(added)), isBad],
    ["the new migration is deleted", () => rmSync(project.path(added)), isGood],
    ["an old migration changes a type", () => project.write("migrations/0002_loans.sql", LOANS.replace("reader TEXT", "reader INTEGER")), isBad],
    ["the old migration is restored", () => project.write("migrations/0002_loans.sql", LOANS), isGood],
    ["an old migration renames a column", () => project.write("migrations/0002_loans.sql", LOANS.replace("reader", "member")), isBad],
    ["the old migration is restored again", () => project.write("migrations/0002_loans.sql", LOANS), isGood],
    ["a new migration depends on the one before it", () => project.write("migrations/0003_index.sql", "CREATE INDEX by_reader ON loans (reader);"), isGood],
    ["renaming it moves it before that one", () => renameSync(project.path("migrations/0003_index.sql"), project.path("migrations/0000_index.sql")), isBad],
    ["renaming it back repairs it", () => renameSync(project.path("migrations/0000_index.sql"), project.path("migrations/0003_index.sql")), isGood],
  ];
  for (const [label, edit, isDone] of steps) {
    watcher.change(edit);
    const [shown, fresh] = await Promise.all([watcher.errors(isDone), project.tsc("--incremental", "false", "--tsBuildInfoFile", "null").then(({ text }) => errorsIn(text))]);
    expect(shown, label).toEqual(fresh);
    expect(isDone(fresh), label).toBe(true);
  }
});

test.concurrent("unsafe discovery is rejected before the first watch build", async () => {
  const project = new Project(FILES, { include: ["src"] });
  await using watcher = new Watcher(project.directory);
  expect((await watcher.errors(isBad)).join("\n")).toContain("error d1-sql3:");
});
