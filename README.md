# d1-sql-mapper

Type-checks plain `.sql` queries against your [Cloudflare D1](https://developers.cloudflare.com/d1/) migrations, in `tsc` and in your editor. It is a [content mapper](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html) for TypeScript 7.1, so there is no codegen step.

```sql
-- src/queries/books-by-author.sql
SELECT b.title, b.subtitle,
       COUNT(l.id) AS loans
  FROM books b
  LEFT JOIN loans l ON l.isbn = b.isbn
 WHERE b.author_id = ?
 GROUP BY b.isbn
```

```ts
import { prepare } from "d1-sql-mapper";
import booksByAuthor from "./queries/books-by-author.sql";

const stmt = prepare(env.DB, booksByAuthor);
const { results } = await stmt.bind(7).all();
// results: {
//   title: string;
//   subtitle: string | null;
//   loans: number;
// }[]

await stmt.bind("seven").all();
// error TS2345: Argument of type
// 'string' is not assignable to
// parameter of type 'number'.
```

`subtitle` can be `null` because the [migration that creates `books`](example/migrations/0001_library.sql) does not declare it `NOT NULL`. Add a migration that renames `title`, and `tsc` points into the query:

```
src/queries/books-by-author.sql(2,8): error d1-sql1: no such column: b.title
```

The mapper replays your migrations into an in-memory SQLite database and compiles each query against it. TypeScript then sees the import as a `Query<Params, Row>`, a string type that carries the query's parameters and row. At runtime it is only the SQL string, because Wrangler bundles `.sql` files as text by default.

## Set up

You need Node.js 24.15 or later and TypeScript 7.1. The tests run against 7.1.2.

The package is not on npm yet, so build a tarball from a checkout of this repository:

```sh
# in your d1-sql-mapper checkout
pnpm install
pnpm pack
```

Then install it, with the path to that checkout:

```sh
# in your Worker project
pnpm add -D typescript@7.1.2 \
  @cloudflare/workers-types \
  ../d1-sql-mapper/d1-sql-mapper-0.2.0.tgz
```

Register the mapper in `tsconfig.json`, and include the migrations directory next to your source:

```json
{
  "compilerOptions": {
    "target": "esnext",
    "lib": ["esnext"],
    "module": "esnext",
    "moduleResolution": "bundler",
    "types": ["@cloudflare/workers-types"],
    "strict": true,
    "noEmit": true
  },
  "include": ["src", "migrations"],
  "contentMappers": [{ "package": "d1-sql-mapper" }]
}
```

If you generate types with `wrangler types`, include the generated file and leave out `@cloudflare/workers-types`.

`tsc` only starts a mapper when you allow it to:

```sh
pnpm exec tsc --runExternalCode
```

The example at the top uses the tables in [`example/migrations`](example/migrations). Copy those files into your own `migrations` directory to try it.

Editors that use the TypeScript 7.1 language server show the same errors, and hovering a result column in a `.sql` file shows its type. TypeScript enables mappers only in trusted workspaces, and the `js/ts.contentMappers.enabled` setting turns them on or off.

### Migrations

`include` has to cover the whole migrations directory, so that a new migration rechecks queries that did not change. Every `.sql` file it matches must be a migration or hold one query. Keep seeds and schema dumps out of the migrations directory, and outside `include` or in `exclude`. Excluding a file inside the migrations directory is an error.

Migrations run in the same order as `wrangler d1 migrations apply`. The mapper does not read your Wrangler config, so if you set `migrations_dir` there, set the directory here too, relative to `tsconfig.json`:

```json
"include": ["src", "db/migrations"],
"contentMappers": [{
  "package": "d1-sql-mapper",
  "options": { "migrations": "db/migrations" }
}]
```

With several databases, give each one its own `tsconfig.json`.

## Run queries

| Helper | Result |
| --- | --- |
| `prepare(db, query)` | A statement. Call `.bind(...params)`, then `.all()`, `.first()` or `.run()` |
| `all(db, query, ...params)` | `Promise<Row[]>` |
| `first(db, query, ...params)` | `Promise<Row \| null>` |
| `run(db, query, ...params)` | `Promise<D1Result<Row>>` |

```ts
import { all, first, prepare, run } from "d1-sql-mapper";

const books = await all(env.DB, booksByAuthor, 7);
const book = await first(env.DB, booksByAuthor, 7);
const { meta } = await run(env.DB, booksByAuthor, 7);

const statement = prepare(env.DB, booksByAuthor).bind(7);
const { results } = await statement.all();
const title = await statement.first("title"); // string | null
```

The `all` helper returns the rows. `statement.all()` returns D1's own result, with the rows in `results` and the metadata in `meta`.

A query without parameters needs no `bind`. A write without `RETURNING` has no rows, so it only accepts `run`.

`env.DB.batch()` takes native statements, so it cannot use the helpers:

```ts
await env.DB.batch([env.DB.prepare(booksByAuthor).bind(7)]);
```

The mapper still checks the SQL in the file, but nothing checks these bindings or types the rows.

The package also exports the types `Query<Params, Row>`, `Statement<Row>`, `SqlValue` (any value D1 can bind) and `RowOf`, which names a query's row:

```ts
import type { RowOf } from "d1-sql-mapper";

type Book = RowOf<typeof booksByAuthor>;
```

These four functions and four types are the whole API. [`example/`](example) is a complete Worker.

## What is inferred

### Rows

| SQL | Type |
| --- | --- |
| `INTEGER`, `REAL` | `number` |
| `TEXT` | `string` |
| `BLOB` | `number[]`, which is how D1 returns it |
| `DATETIME`, `BOOLEAN`, `DECIMAL` and other `NUMERIC` types | `string \| number`, because SQLite keeps text it cannot convert |
| No declared type, `ANY`, or anything not understood | `unknown` |

- A column can be `null` unless it is `NOT NULL`, an `INTEGER PRIMARY KEY`, or part of the key of a `STRICT` or `WITHOUT ROWID` table. SQLite allows NULL in a plain `TEXT PRIMARY KEY`.
- The optional side of a `LEFT`, `RIGHT` or `FULL JOIN` can be `null`. So can `SUM`, `MIN`, `MAX` and `AVG` when no row may match.
- Conditions narrow: after `WHERE isbn = ?` or `isbn IS NOT NULL`, `isbn` is not `null`.
- Expressions, `CASE`, functions, windows, subqueries, views, `WITH RECURSIVE`, `UNION`, `RETURNING` and `*` are followed.
- A cast settles a type that SQL leaves open, as in `CAST(json_extract(data, '$.name') AS TEXT)`.

### Parameters

- A parameter takes its type and name from the column or expression it meets. For example, `WHERE author_id = ?` gives `author_id: number`.
- It accepts `null` where NULL is stored or tested, as in `SET subtitle = ?` or `?1 IS NULL OR title = ?1`. It does not in `title = ?`, which NULL never matches.
- A parameter that nothing constrains is a `SqlValue`.
- Prefer `?` and `?1`, the only forms [Cloudflare supports](https://developers.cloudflare.com/d1/worker-api/prepared-statements/). `:name`, `@name` and `$name` also type-check and work in local D1. All of them are passed by position, and a repeated parameter is passed once.

## Errors

- `d1-sql1`: a query or migration has an error. The position is in the `.sql` file.
- `d1-sql2`: the mapper's `options` are invalid.
- `d1-sql3`: `include` does not cover the migrations directory, or `exclude` matches `.sql` files in it. A new migration could then go unnoticed.
- `d1-sql4`: the migrations directory, or a file in it, cannot be read.

Queries are checked whether or not a file imports them. Besides broken SQL, `d1-sql1` covers:

- SQL that SQLite accepts but D1 refuses, such as `power()`, more than 100 parameters, or a comment after the final semicolon
- a query file with more than one statement
- two result columns with the same name, because D1 keeps only the last

A wrong binding or a misspelled row property is an ordinary TypeScript error in the calling file.

## Scope and limits

Native D1 calls are not checked. `env.DB.prepare(...)` still takes any string and any bindings, including an imported query with the wrong ones. The helpers do not validate values at runtime. An `any` binding or a type assertion still gets past the types.

The helpers do not accept a session from `env.DB.withSession()`, because it lacks the `exec`, `withSession` and `dump` methods of a `D1Database`. Code that uses read replication has to call the session's own `prepare()`, which is unchecked. Helper statements also have no `.raw()`.

Queries are static. This is not a query builder. Each file holds one complete statement, and SQL assembled at runtime has no types. An optional filter can often stay in one query, as in [`search-books.sql`](example/src/queries/search-books.sql).

TypeScript 7.1.2 sends every `.sql` file to the mapper again each time `tsc` runs. The `--incremental` flag does not avoid this, even when nothing changed. Compared with importing the same files as untyped strings, a run took about 0.12 seconds longer with 100 small queries and 0.25 seconds longer with 500, on a six-core i7-10750H. When that machine was heavily loaded, the difference reached 0.7 seconds.

One SQL error hides type errors. `tsc` stops before checking types when a mapped file has an error, so fix `d1-sql1` first.

Types describe the schema, not the stored data. SQLite lets an `INTEGER` column hold text unless the table is `STRICT`. Integers above 2^53 lose precision, because D1 returns every number as a JavaScript number. Arithmetic that overflows to infinity gives `null` where the type says `number`.

Only `.sql` files directly inside the migrations directory count as migrations. Drizzle's `0001_init/migration.sql` layout and Wrangler's `migrations_pattern` are not supported. Nested files are checked as queries instead, so the errors are misleading: "a query file holds one statement", or "no such table" in your queries.

The bundled parser can lag behind SQLite. It reports newer syntax such as `1_000` as not supported yet.

## Trust

`--runExternalCode` lets `tsc` run programs named by packages in your project, so treat a mapper like a build script. This one starts `node dist/mapper.js`, reads `tsconfig.json`, any configs it extends and the migrations directory, and runs your migrations in an in-memory SQLite database that cannot attach files. It compiles your queries but does not run them, apart from evaluating date and time calls with only literal arguments, such as `date('now')`, to see whether they are NULL. It never connects to a D1 database, uses the network or writes to disk.

The mapper stays out of your Worker. The bundle only gets the helpers, which are under 1 kB.

## Develop

```sh
pnpm install
pnpm check
```

`pnpm check` runs what CI runs: build, types, lint, unused code, tests and the example.

## License

[MIT](LICENSE)
