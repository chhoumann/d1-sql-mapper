declare const params: unique symbol;
declare const row: unique symbol;

/** A value D1 can bind. */
export type SqlValue = string | number | boolean | null | ArrayBuffer | Uint8Array;

/** The plain SQL string that Wrangler bundles, carrying the parameters it takes and the rows it returns. */
export type Query<Params extends readonly unknown[], Row> = string & {
  readonly [params]: Params;
  readonly [row]: Row;
};

/** The row type of an imported query: `RowOf<typeof query>`. */
export type RowOf<Q> = Q extends Query<infer _Params, infer Row> ? Row : never;
