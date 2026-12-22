import { expect, test } from "vitest";
import { Project } from "./project.ts";

test.each([
  { include: ["src"] },
  { include: ["src", "migrations"], exclude: ["migrations"] },
  { include: ["src", "migrations"], exclude: ["**/*.sql"] },
  { include: ["src", "migrations/*.sql"], exclude: ["migrations/0009_new.sql"] },
  { include: ["src", "migrations/0001_library.sql", "migrations/0002_loans.sql"] },
])("unsafe migration discovery fails before a watcher can go stale: %j", async (config) => {
  const project = new Project({ "src/unrelated.ts": "export const wrong: number = 'wrong';" });
  project.write("tsconfig.json", JSON.stringify({ extends: "./base.json", ...config, contentMappers: [{ package: "d1-sql-mapper" }] }));
  project.write("base.json", JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "esnext", lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: ["@cloudflare/workers-types"] } }));
  const result = await project.tsc();
  expect(result.text, "BUG: excluded future migrations must produce an actionable setup diagnostic").toContain("error d1-sql3:");
  expect(result.text).toContain("include");
});

test.each([{ migrations: null }, { migrations: "" }, { migrations: 1 }, { migration: "migrations" }])("invalid mapper options are not silently accepted: %j", async (options) => {
  const project = new Project({}, { contentMappers: [{ package: "d1-sql-mapper", options }] });
  expect((await project.tsc()).text, "BUG: invalid options must be visible to the compiler").toContain("error d1-sql2:");
});

test.each([
  { include: ["src", "migrations"] },
  { include: ["**/*.ts", "**/*.sql"], exclude: ["node_modules", "**/fixtures/**"] },
  { include: ["src", "migrations/*.sql"], exclude: ["migrations/*.txt"] },
])("effective inherited/glob configurations remain supported: %j", async (config) => {
  const project = new Project();
  project.write("base.json", JSON.stringify({ ...config }));
  project.write("tsconfig.json", JSON.stringify({ extends: "./base.json", compilerOptions: { strict: true, noEmit: true, target: "esnext", lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: ["@cloudflare/workers-types"] }, contentMappers: [{ package: "d1-sql-mapper" }] }));
  expect(await project.tsc()).toEqual({ exit: 0, text: "" });
});


test("inherited patterns remain relative to the config that declares them", async () => {
  const project = new Project();
  project.write("config/base.json", JSON.stringify({ include: ["../src", "../migrations/*.sql"], exclude: ["../src/fixtures"] }));
  project.write("tsconfig.json", JSON.stringify({ extends: "./config/base.json", compilerOptions: { strict: true, noEmit: true, target: "esnext", lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: ["@cloudflare/workers-types"] }, contentMappers: [{ package: "d1-sql-mapper" }] }));
  expect(await project.tsc()).toEqual({ exit: 0, text: "" });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable migration reports its path instead of failing the mapper", async () => {
  const { chmodSync } = await import("node:fs");
  const project = new Project();
  const file = project.path("migrations/0001_library.sql");
  chmodSync(file, 0);
  try {
    const result = await project.tsc();
    expect(result.text, "BUG: unreadable migrations must produce a stable actionable diagnostic").toContain("error d1-sql4:");
    expect(result.text).toContain("0001_library.sql");
    expect(result.text).not.toContain("TS18069");
  } finally {
    chmodSync(file, 0o644);
  }
});
