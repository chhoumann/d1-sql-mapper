import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ROOT, run, temporaryDirectory } from "./project.ts";

/** pnpm is run by path when a script started the tests, because Windows cannot spawn its launcher. */
const pnpm = (args: string[], cwd: string) => (process.env["npm_execpath"]?.endsWith("js") ? run(process.execPath, [process.env["npm_execpath"], ...args], cwd) : run("pnpm", args, cwd));

test("the packed package works in a clean project", async () => {
  const directory = temporaryDirectory();
  const packed = await pnpm(["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], ROOT);
  const { filename, files } = JSON.parse(packed.text.slice(packed.text.search(/^\{$/m))) as { filename: string; files: { path: string }[] };
  expect(files.map((f) => f.path).toSorted()).toEqual(["LICENSE", "README.md", "THIRD_PARTY_LICENSES", "dist/client.d.ts", "dist/client.js", "dist/mapper.js", "package.json"]);

  for (const path of ["src", "migrations", "tsconfig.json"]) cpSync(join(ROOT, "example", path), join(directory, path), { recursive: true });
  const { devDependencies } = JSON.parse(readFileSync(join(ROOT, "example/package.json"), "utf8")) as { devDependencies: Record<string, string> };
  const { wrangler: _, ...needed } = devDependencies;
  writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true, type: "module", devDependencies: { ...needed, "d1-sql-mapper": `file:${filename}` } }));
  const workspace = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  writeFileSync(join(directory, "pnpm-workspace.yaml"), workspace.slice(workspace.indexOf("minimumReleaseAge:")));
  const installed = await pnpm(["install", "--prefer-offline", "--ignore-scripts"], directory);
  expect(installed.exit, installed.text).toBe(0);
  for (const { path } of files) {
    const occurrences = readFileSync(join(directory, "node_modules/d1-sql-mapper", path), "utf8").match(/\u2014/g)?.length ?? 0;
    expect(occurrences, `Packed file ${path} must not contain U+2014`).toBe(0);
  }

  const resolved = await run(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { prepare, all, first, run } from "d1-sql-mapper";
    assert.deepEqual([prepare, all, first, run].map(f => typeof f), Array(4).fill("function"));
    for (const path of ["package.json", "dist/mapper.js", "dist/client.js", "src/client.ts"]) {
      await assert.rejects(import("d1-sql-mapper/" + path), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
  `], directory);
  expect(resolved).toEqual({ exit: 0, text: "" });
  writeFileSync(join(directory, "src/private.ts"), `
// @ts-expect-error package metadata is private
import metadata from "d1-sql-mapper/package.json";
// @ts-expect-error mapper implementation is private
import mapper from "d1-sql-mapper/dist/mapper.js";
// @ts-expect-error runtime implementation is private
import client from "d1-sql-mapper/dist/client.js";
export { metadata, mapper, client };
`);
  const check = () => run(process.execPath, [join(directory, "node_modules/typescript/bin/tsc"), "--pretty", "false", "--runExternalCode"], directory);
  expect(await check()).toEqual({ exit: 0, text: "" });
  writeFileSync(join(directory, "src/queries/author-stats.sql"), "SELECT nmae FROM authors");
  expect((await check()).text).toContain("src/queries/author-stats.sql(1,8): error d1-sql1: no such column: nmae");
}, 60_000);
