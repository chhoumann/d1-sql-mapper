import { spawn } from "node:child_process";
import { cpSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { ROOT, run, temporaryDirectory, TSC } from "./project.ts";

const WRANGLER = join(ROOT, "example/node_modules/wrangler/bin/wrangler.js");

test("stock Wrangler bundles the plain SQL and runs it against local D1", async () => {
  const directory = temporaryDirectory();
  for (const path of ["src", "migrations", "wrangler.jsonc", "package.json", "tsconfig.json"]) cpSync(join(ROOT, "example", path), join(directory, path), { recursive: true });
  symlinkSync(join(ROOT, "example/node_modules"), join(directory, "node_modules"), "junction");
  const env = { ...process.env, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(directory, "logs"), XDG_CONFIG_HOME: join(directory, "config") };
  const wrangler = async (...args: string[]) => {
    const { exit, text } = await run(process.execPath, [WRANGLER, ...args], directory, env);
    expect(exit, text).toBe(0);
  };

  writeFileSync(join(directory, "src/queries/named.sql"), "SELECT :a AS a, @b AS b, :a AS again, ?1 AS first");
  writeFileSync(join(directory, "src/queries/update.sql"), "UPDATE authors SET born = ? WHERE id = ?");
  writeFileSync(join(directory, "src/queries/author.sql"), "SELECT name, born FROM authors WHERE id = ?");
  const entry = join(directory, "src/index.ts");
  writeFileSync(entry, `import { prepare, first, run } from "d1-sql-mapper";
import named from "./queries/named.sql";
import update from "./queries/update.sql";
import author from "./queries/author.sql";
${readFileSync(entry, "utf8").replace('const url = new URL(request.url);', `const url = new URL(request.url);
    if (url.pathname === "/helpers") {
      const metadata = await run(env.DB, update, 1980, 2);
      const statement = prepare(env.DB, author).bind(2);
      return Response.json({
        rows: (await prepare(env.DB, named).bind("x", "y").all()).results,
        row: await statement.first(),
        column: await statement.first("name"),
        missing: await first(env.DB, author, 999),
        changes: metadata.meta.changes,
        results: metadata.results,
      });
    }`)}
`);
  writeFileSync(join(directory, "migrations/0003_seed.sql"), "INSERT INTO authors VALUES (1, 'Ada', NULL), (2, 'Bo', 1970); INSERT INTO books VALUES ('x1', 1, 'Engines', NULL, 12.5);");
  expect(await run(TSC, ["--runExternalCode", "--pretty", "false"], directory)).toEqual({ exit: 0, text: "" });
  await Promise.all([
    wrangler("deploy", "--dry-run", "--outdir", "out"),
    wrangler("d1", "migrations", "apply", "example", "--local"),
  ]);

  const output = readdirSync(join(directory, "out"));
  const texts = output.map((file) => readFileSync(join(directory, "out", file), "utf8"));
  for (const query of ["search-books", "author-stats", "lend-book"]) {
    expect(texts).toContain(readFileSync(join(directory, `src/queries/${query}.sql`), "utf8"));
  }
  const script = texts[output.indexOf("index.js")]!;
  expect(script).not.toMatch(/sqlite3-parser|node:sqlite|loadDatabase/);

  const port = await new Promise<number>((done) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" ? address!.port : 0));
    });
  });
  const child = spawn(process.execPath, [WRANGLER, "dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--show-interactive-dev-session=false"], { cwd: directory, env, stdio: "ignore" });
  try {
    const url = `http://127.0.0.1:${port}`;
    for (const end = Date.now() + 40_000; ; await sleep(100)) {
      if (await fetch(url).then((r) => r.status === 404, () => false)) break;
      if (Date.now() > end) throw new Error("wrangler dev did not start");
    }
    expect(await (await fetch(`${url}/helpers`)).json()).toEqual({
      rows: [{ a: "x", b: "y", again: "x", first: "x" }],
      row: { name: "Bo", born: 1980 },
      column: "Bo",
      missing: null,
      changes: 1,
      results: [],
    });
    const post = await fetch(`${url}/loans`, { method: "POST", body: JSON.stringify({ isbn: "x1", reader: "Cy" }) });
    expect(await post.json()).toEqual({ id: 1, due: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
    expect(await (await fetch(`${url}/books`)).json()).toEqual([{ isbn: "x1", title: "Engines", author: "Ada", subtitle: "", due: expect.any(String) }]);
    expect(await (await fetch(`${url}/books?title=none`)).json()).toEqual([]);
    expect(await (await fetch(`${url}/authors`)).json()).toEqual([{ name: "Ada", books: 1, average_price: 12.5 }, { name: "Bo", books: 0, average_price: null }]);
  } finally {
    const exited = new Promise((done) => child.once("exit", done));
    if (child.kill()) await exited;
  }
}, 120_000);
