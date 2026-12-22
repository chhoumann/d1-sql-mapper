import type { Query } from "d1-sql-mapper";

/** Runs a query with the parameters it declares and returns the rows it declares. */
export async function all<Params extends readonly unknown[], Row>(db: D1Database, query: Query<Params, Row>, ...params: Params): Promise<Row[]> {
  const { results } = await db.prepare(query).bind(...params).all<Row>();
  return results;
}
