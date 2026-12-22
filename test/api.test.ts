import { expect, test } from "vitest";
import { Project } from "./project.ts";

test("public prepare preserves bindings and rows without caller-written wrappers", async () => {
  const project = new Project({
    "src/queries/read.sql": "SELECT title, subtitle FROM books WHERE author_id = ? AND isbn = ?",
    "src/queries/write.sql": "UPDATE books SET subtitle = ? WHERE isbn = ?",
    "src/queries/no-params.sql": "SELECT COUNT(*) AS count FROM books",
    "src/api.ts": `import { prepare, all, first, run, type Query, type RowOf } from "d1-sql-mapper";
import read from "./queries/read.sql";
import write from "./queries/write.sql";
import count from "./queries/no-params.sql";
declare const db: D1Database;
const bound = prepare(db, read).bind(1, "book");
const rows: { title: string; subtitle: string | null }[] = (await bound.all()).results;
const title: string | null = await bound.first("title");
const row: RowOf<typeof read> | null = await first(db, read, 1, "book");
const direct: typeof rows = await all(db, read, 1, "book");
const total: number | null = await prepare(db, count).first("count");
await run(db, write, null, "book");
await bound.run();
// @ts-expect-error missing bindings
prepare(db, read).all();
// @ts-expect-error swapped bindings
prepare(db, read).bind("book", 1);
// @ts-expect-error missing binding
prepare(db, read).bind(1);
// @ts-expect-error excess binding
prepare(db, read).bind(1, "book", 2);
// @ts-expect-error optional binding
prepare(db, read).bind(1, undefined);
// @ts-expect-error no row overrides
bound.all<{ invented: Date }>();
// @ts-expect-error no invented column
bound.first("invented");
// @ts-expect-error non-result statements have no all
prepare(db, write).bind(null, "book").all();
// @ts-expect-error plain strings have no contract
prepare(db, "SELECT 1");
// @ts-expect-error bindings cannot widen the query contract
all(db, read, "one", "book");
// @ts-expect-error parameter contract is invariant
const widened: Query<[number | string, string], RowOf<typeof read>> = read;
declare const erased: any;
// @ts-expect-error erased query has no contract
prepare(db, erased);
declare const union: typeof read | typeof count;
// @ts-expect-error choose a query before binding it
prepare(db, union);
export { rows, title, row, direct, total, widened };
`,
  });
  expect(await project.tsc(), "BUG: the public root must provide exact query execution without local wrappers").toEqual({ exit: 0, text: "" });
});
