# d1-sql-mapper

Typed [Cloudflare D1](https://developers.cloudflare.com/d1/) queries from plain `.sql` files.

```sql
-- src/queries/books-by-author.sql
SELECT b.title, b.subtitle, COUNT(l.id) AS loans
  FROM books b
  LEFT JOIN loans l ON l.isbn = b.isbn
 WHERE b.author_id = ?
 GROUP BY b.isbn
```

```ts
import { all } from "d1-sql-mapper";
import booksByAuthor from "./queries/books-by-author.sql";

const books = await all(env.DB, booksByAuthor, 7);
//    ^ { title: string; subtitle: string | null; loans: number }[]

await all(env.DB, booksByAuthor, "seven");
// error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.
```

Rename `title` in a migration, and `tsc` points into the query:

```
src/queries/books-by-author.sql(1,8): error d1-sql1: no such column: b.title
```

There is no code generation, no annotation syntax and no bundler plugin. Wrangler bundles `.sql` files as strings on its own, and query helpers pass that string directly to D1. The types come from a [TypeScript content mapper](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html), which replays your migrations into an in-memory SQLite database and compiles each query against it.

## Set up

You need TypeScript 7.1.2 or later and Node.js 24.15 or later. The package is not on npm yet, so install a tarball made with `pnpm pack`:

```sh
pnpm add -D ./d1-sql-mapper-0.2.0.tgz typescript@7.1.2 @cloudflare/workers-types
```

Register the mapper in `tsconfig.json`, and include your migrations:

```json
{
  "compilerOptions": { "module": "esnext", "moduleResolution": "bundler", "lib": ["esnext"], "types": ["@cloudflare/workers-types"], "noEmit": true, "strict": true },
  "include": ["src", "migrations"],
  "contentMappers": [{ "package": "d1-sql-mapper" }]
}
```

Then run the compiler with the flag that lets it start a mapper:

```sh
tsc --runExternalCode
```

The mapper reports `d1-sql3` when migration discovery cannot cover new files. Include the whole migrations directory or its `*.sql` glob, and do not exclude migrations.

Every `.sql` file that `include` matches must be a migration or hold one query. Keep seeds and schema dumps elsewhere, or list them in `exclude`.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `migrations` | `"migrations"` | Directory of migrations, relative to `tsconfig.json`. Files directly inside it run in the same order as `wrangler d1 migrations apply`. |

```json
{ "package": "d1-sql-mapper", "options": { "migrations": "db/migrations" } }
```

With several databases, give each one its own `tsconfig.json`.

## Run a query

An import is a `Query<Params, Row>`: a string that remembers its parameters and rows. Import the execution helpers from the package root:

```ts
import { all, first, prepare, run } from "d1-sql-mapper";

const books = await all(env.DB, booksByAuthor, 7);
const book = await first(env.DB, booksByAuthor, 7); // row or null
const statement = prepare(env.DB, booksByAuthor).bind(7);
const result = await statement.all(); // typed results and D1 metadata
const title = await statement.first("title"); // string or null
await run(env.DB, booksByAuthor, 7); // D1 result and metadata
```

Queries with no parameters can execute immediately after `prepare`. Statements without result columns expose `run`; `all` and `first` require result columns, including `RETURNING`. The helpers use the stock `@cloudflare/workers-types` types.

The native `env.DB.prepare(string)` API remains independent and accepts untyped SQL. Type assertions and erased binding values can bypass TypeScript checks; the helpers do not validate values at runtime.

`RowOf<typeof query>` names a query's row type. [`example/`](example) is a complete Worker.

## What is inferred

**Rows**

| SQL | Type |
| --- | --- |
| `INTEGER`, `REAL` | `number` |
| `TEXT` | `string` |
| `BLOB` | `number[]`, which is how D1 returns it |
| `DATETIME`, `BOOLEAN`, `DECIMAL` and other `NUMERIC` types | `string \| number`, because SQLite keeps text it cannot convert |
| No declared type, `ANY`, or anything not understood | `unknown` |

- A column can be `null` unless it is `NOT NULL`, an `INTEGER PRIMARY KEY`, or part of the key of a `STRICT` or `WITHOUT ROWID` table. SQLite allows NULL in a plain `TEXT PRIMARY KEY`.
- The optional side of a `LEFT`, `RIGHT` or `FULL JOIN` can be `null`, and so can `SUM`, `MIN`, `MAX` and `AVG` when no row may match.
- Conditions narrow: after `WHERE isbn = ?` or `isbn IS NOT NULL`, `isbn` is not `null`.
- Expressions, `CASE`, functions, windows, subqueries, views, `WITH RECURSIVE`, `UNION`, `RETURNING` and `*` are followed. A cast such as `CAST(json_extract(data, '$.name') AS TEXT)` settles a type that SQL leaves open.

**Parameters**

- A parameter takes the type of the column or expression it meets, and its name: `WHERE author_id = ?` gives `author_id: number`.
- It accepts `null` where NULL is stored or tested, as in `SET subtitle = ?` or `?1 IS NULL OR title = ?1`. It does not in `title = ?`, which NULL never matches.
- `?`, `?1`, `:name`, `@name` and `$name` all work, and a repeated parameter is passed once. They are passed by position. Prefer `?` and `?1`: [Cloudflare supports only those](https://developers.cloudflare.com/d1/worker-api/prepared-statements/), although local D1 accepts the others.
- A parameter that nothing constrains is a `SqlValue`, any value D1 can bind.

**Errors**

Broken SQL is reported where it goes wrong, whether or not a file imports the query. So is SQL that SQLite accepts but D1 refuses, such as `power()`, more than 100 parameters, or a comment after the final semicolon. Two result columns with one name are an error too, because D1 keeps only the last.

## Limits

- **Types describe the schema, not the stored data.** SQLite lets an `INTEGER` column hold text unless the table is `STRICT`.
- **Infinity reads as `null`.** D1 returns JSON, which has no infinity, so arithmetic that overflows can give `null` where the type says `number`.
- **Integers above 2^53 lose precision**, as D1 returns every number as a JavaScript number.
- **One SQL error hides type errors.** TypeScript stops before checking types when a mapped file has an error.
- **`migrations_pattern` and nested migration directories** are not read.
- **Newer SQLite syntax** can be ahead of the bundled parser, which reports it as not supported. Digit separators such as `1_000` are one example.

## Trust

`--runExternalCode` lets `tsc` run programs named by packages in your project, so treat a mapper like a build script. This one starts `node dist/mapper.js`, reads the migrations directory, and runs your migrations in an in-memory SQLite database that cannot attach files. It never connects to a D1 database, uses the network or writes to disk. It does not run your queries, only compiles them.

## Develop

```sh
pnpm install
pnpm check
```

## License

[MIT](LICENSE)
