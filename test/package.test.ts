import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ROOT, run, temporaryDirectory } from "./project.ts";

/** pnpm is run by path when a script started the tests, because Windows cannot spawn its launcher. */
const pnpm = (args: string[], cwd: string) => (process.env["npm_execpath"]?.endsWith("js") ? run(process.execPath, [process.env["npm_execpath"], ...args], cwd) : run("pnpm", args, cwd));

test("the packed package works in a clean project", async () => {
  const directory = temporaryDirectory();
  const packed = await pnpm(["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], ROOT);
  const { filename, files } = JSON.parse(packed.text.slice(packed.text.indexOf("{"))) as { filename: string; files: { path: string }[] };
  expect(files.map((f) => f.path).toSorted()).toEqual(["LICENSE", "README.md", "THIRD_PARTY_LICENSES", "dist/mapper.js", "index.d.ts", "package.json"]);

  for (const path of ["src", "migrations", "tsconfig.json"]) cpSync(join(ROOT, "example", path), join(directory, path), { recursive: true });
  const { devDependencies } = JSON.parse(readFileSync(join(ROOT, "example/package.json"), "utf8")) as { devDependencies: Record<string, string> };
  const { wrangler: _, ...needed } = devDependencies;
  writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true, type: "module", devDependencies: { ...needed, "d1-sql-mapper": `file:${filename}` } }));
  const workspace = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  writeFileSync(join(directory, "pnpm-workspace.yaml"), workspace.slice(workspace.indexOf("minimumReleaseAge:")));
  const installed = await pnpm(["install", "--prefer-offline", "--ignore-scripts"], directory);
  expect(installed.exit, installed.text).toBe(0);

  const check = () => pnpm(["exec", "tsc", "--pretty", "false", "--runExternalCode"], directory);
  expect(await check()).toEqual({ exit: 0, text: "" });
  writeFileSync(join(directory, "src/queries/author-stats.sql"), "SELECT nmae FROM authors");
  expect((await check()).text).toContain("src/queries/author-stats.sql(1,8): error d1-sql1: no such column: nmae");
}, 60_000);
