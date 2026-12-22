# d1-sql-mapper

A TypeScript content mapper that types `.sql` files for Cloudflare D1. `tsc` starts `dist/mapper.js` and talks JSON-RPC to it over stdio.

## Commands

- `pnpm check` runs everything CI runs: build, types, lint, unused code, tests and the example.
- `pnpm build && pnpm vitest run test/infer.test.ts` is the quickest loop for inference work.
- Tests run `dist/mapper.js`, so build first after changing `src/`.

## Layout

| File | Role |
| --- | --- |
| `src/mapper.ts` | Entry point: the protocol's requests |
| `src/rpc.ts` | JSON-RPC framing |
| `src/migrations.ts` | Reads and replays migrations, and computes `configIdentity` |
| `src/schema.ts` | The in-memory SQLite database, with D1's limits and function list |
| `src/analyze.ts` | One query: errors and where they are, then types |
| `src/infer.ts` | Parameter and row types from the syntax tree |
| `src/functions.ts` | Every function D1 allows, with its result type |
| `src/virtual.ts` | The TypeScript a query stands for |
| `index.d.ts` | The public types |

## Rules

- **Never promise more than SQLite keeps.** When unsure, infer a wider type or `unknown`. `test/expressions.test.ts` checks every function and operator against real values.
- **SQLite decides whether SQL is valid.** Do not validate SQL in our code, except for what D1 refuses and SQLite accepts.
- **Always answer a `transform`.** TypeScript stops using a mapper after five failed requests, and waits forever for a missing reply.
- **Watch mode relies on two things.** `watchedFiles` covers edits to migrations known when the project opened. The import chain between migrations in `src/virtual.ts` covers added files. `test/watch.test.ts` compares each step with a fresh compiler.
- **A running watcher keeps the mapper it started.** Bump the version in `package.json`, or restart it, to load a new build.
- **Map with atoms, never verbatim spans.** An editor writes a rename through a verbatim span, which would change a column name in the query.
- **Nothing ships to the Worker.** The package exports types only.
- `typescript` is pinned. Use the local compiler, never an unpinned `npx tsc`.
