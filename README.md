# d1-sql-mapper

Type-checks plain `.sql` queries against your [Cloudflare D1](https://developers.cloudflare.com/d1/) migrations, in `tsc` and in your editor. It is a [content mapper](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html) for TypeScript 7.1, so there is no codegen step.

```sql
-- src/queries/books-by-author.sql
SELECT b.title, b.subtitle, COUNT(l.id) AS loans
  FROM books b
  LEFT JOIN loans l ON l.isbn = b.isbn
 WHERE b.author_id = ?
 GROUP BY b.isbn
```

```ts
import { prepare } from "d1-sql-mapper";
import booksByAuthor from "./queries/books-by-author.sql";

const { results } = await prepare(env.DB, booksByAuthor).bind(7).all();
//      ^ { title: string; subtitle: string | null; loans: number }[]

await prepare(env.DB, booksByAuthor).bind("seven").all();
// error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.
```

`subtitle` can be `null` because the migration that creates `books` does not declare it `NOT NULL`. Add a migration that renames `title`, and `tsc` points into the query:

```
src/queries/books-by-author.sql(2,8): error d1-sql1: no such column: b.title
```

The mapper replays your migrations into an in-memory SQLite database and compiles each query against it. TypeScript then sees the import as a `Query<Params, Row>`, a string type that carries the query's parameters and row. At runtime it is only the SQL string, because Wrangler bundles `.sql` files as text by default.

## Set up

You need Node.js 24.15 or later and TypeScript 7.1. The tests run against 7.1.2.

The package is not on npm yet. Build a tarball from a checkout of this repository:

```sh
pnpm install
pnpm pack
```

Then install it in your Worker project, with the path to your checkout:

```sh
pnpm add -D ../d1-sql-mapper/d1-sql-mapper-0.2.0.tgz typescript@7.1.2 @cloudflare/workers-types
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

If you generate types with `wrangler types`, include that file instead and leave out `@cloudflare/workers-types`.

`tsc` only starts a mapper when you allow it to:

```sh
tsc --runExternalCode
```

Editors that use the TypeScript 7.1 language server show the same errors, and hovering a result column in a `.sql` file shows its type. TypeScript enables mappers only in trusted workspaces, and the `js/ts.contentMappers.enabled` setting turns them on or off.

### Migrations

`include` has to cover the whole migrations directory, so that a new migration rechecks queries that did not change. Every `.sql` file it matches must be a migration or hold one query. Keep seeds and schema dumps somewhere else, or list them in `exclude`.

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

The package also exports the types `Query<Params, Row>`, `Statement<Row>`, `SqlValue` (any value D1 can bind) and `RowOf`, which names a query's row:

```ts
import type { RowOf } from "d1-sql-mapper";

type Book = RowOf<typeof booksByAuthor>;
```

These four functions and four types are the whole API. Deep imports are blocked. [`example/`](example) is a complete Worker.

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

- A parameter takes its type and name from the column or expression it meets: `WHERE author_id = ?` gives `author_id: number`.
- It accepts `null` where NULL is stored or tested, as in `SET subtitle = ?` or `?1 IS NULL OR title = ?1`. It does not in `title = ?`, which NULL never matches.
- A parameter that nothing constrains is a `SqlValue`.
- Prefer `?` and `?1`, the only forms [Cloudflare supports](https://developers.cloudflare.com/d1/worker-api/prepared-statements/). `:name`, `@name` and `$name` also type-check and work in local D1. All of them are passed by position, and a repeated parameter is passed once.

## Errors

| Code | Meaning |
| --- | --- |
| `d1-sql1` | A query or migration has an error. The position is in the `.sql` file. |
| `d1-sql2` | The mapper's `options` are invalid. |
| `d1-sql3` | `include` or `exclude` leaves out part of the migrations directory, so a new migration could go unnoticed. |
| `d1-sql4` | The migrations directory, or a file in it, cannot be read. |

Queries are checked whether or not a file imports them. Besides broken SQL, `d1-sql1` covers:

- SQL that SQLite accepts but D1 refuses, such as `power()`, more than 100 parameters, or a comment after the final semicolon
- a query file with more than one statement
- two result columns with the same name, because D1 keeps only the last

A wrong binding or a misspelled row property is an ordinary TypeScript error in the calling file.

## Scope and limits

Native D1 calls are not checked. `env.DB.prepare(...)` still takes any string and any bindings, including an imported query with the wrong ones. `env.DB.batch()` takes native statements, so a batch has to use that route. The helpers do not validate values at runtime, and `any` or a type assertion gets past them as it does everywhere in TypeScript.

Queries are static. This is not a query builder. Each file holds one complete statement, and SQL assembled at runtime has no types. Optional filters can often stay in one query, as in `?1 IS NULL OR title = ?1`.

Every `tsc` run pays for the mapper. TypeScript 7.1.2 starts it and sends it every `.sql` file in the program on each run, even with `--incremental` and no changes. Compared with importing the same files as untyped strings, that added 0.2 to 0.7 seconds for 100 to 500 small queries on a busy six-core i7-10750H.

One SQL error hides type errors. `tsc` stops before checking types when a mapped file has an error, so fix `d1-sql1` first.

Types describe the schema, not the stored data. SQLite lets an `INTEGER` column hold text unless the table is `STRICT`. Integers above 2^53 lose precision, because D1 returns every number as a JavaScript number. Arithmetic that overflows to infinity gives `null` where the type says `number`.

Some layouts and syntax are not supported. `migrations_pattern` and nested migration directories are not read. The bundled parser can lag behind SQLite, and reports newer syntax such as `1_000` as not supported yet.

## Trust

`--runExternalCode` lets `tsc` run programs named by packages in your project, so treat a mapper like a build script. This one starts `node dist/mapper.js`, reads the migrations directory, and runs your migrations in an in-memory SQLite database that cannot attach files. It compiles your queries but does not run them. It never connects to a D1 database, uses the network or writes to disk.

The mapper stays out of your Worker. The bundle only gets the helpers, which are under 1 kB.

## Develop

```sh
pnpm install
pnpm check
```

`pnpm check` runs what CI runs: build, types, lint, unused code, tests and the example.

## License

[MIT](LICENSE)
