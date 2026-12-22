declare const params: unique symbol;
declare const row: unique symbol;

/** A value D1 can bind. */
export type SqlValue = string | number | boolean | null | ArrayBuffer | Uint8Array;

/** Plain SQL with an invariant parameter tuple and its inferred result row. */
export type Query<Params extends readonly unknown[], Row> = string & {
  readonly [params]: (values: Params) => Params;
  readonly [row]: Row;
};

type AnyQuery = string & { readonly [params]: (values: never) => readonly unknown[]; readonly [row]: unknown };
type ParamsOf<Q extends AnyQuery> = Q[typeof params] extends ((values: never) => infer P extends readonly unknown[]) ? P : never;
export type RowOf<Q> = Q extends { readonly [row]: infer Row } ? Row : never;
type IsUnion<T, Whole = T> = T extends Whole ? [Whole] extends [T] ? false : true : never;
type ExactQuery<Q extends AnyQuery> = 0 extends 1 & Q ? never : true extends IsUnion<Q> ? never : number extends ParamsOf<Q>["length"] ? never : Q;

type ResultStatement<Row> = {
  all(): Promise<D1Result<Row>>;
  first(): Promise<Row | null>;
  first<Column extends keyof Row & string>(column: Column): Promise<Row[Column] | null>;
};

/** An executable statement. Reads expose results; writes without RETURNING expose run only. */
export type Statement<Row> = { run(): Promise<D1Result<Row>> } & ([Row] extends [never] ? object : ResultStatement<Row>);
type Prepared<Q extends AnyQuery> = {
  bind(...values: ParamsOf<Q>): Statement<RowOf<Q>>;
} & (ParamsOf<Q> extends readonly [] ? Statement<RowOf<Q>> : object);

function statement<Row>(native: D1PreparedStatement): Statement<Row> {
  return {
    run: () => native.run<Row>(),
    all: () => native.all<Row>(),
    first: (column?: string) => column === undefined ? native.first<Row>() : native.first(column),
  } as Statement<Row>;
}

/** Prepare an imported query. Bind its exact tuple before executing it. */
export function prepare<Q extends AnyQuery>(db: D1Database, query: Q & ExactQuery<Q>): Prepared<Q> {
  const native = db.prepare(query);
  return { ...statement<RowOf<Q>>(native), bind: (...values: ParamsOf<Q>) => statement<RowOf<Q>>(native.bind(...values)) } as Prepared<Q>;
}

/** Execute a result-producing query and return its rows. */
export async function all<Q extends AnyQuery>(db: D1Database, query: Q & ExactQuery<Q> & ([RowOf<Q>] extends [never] ? never : unknown), ...values: NoInfer<ParamsOf<Q>>): Promise<RowOf<Q>[]> {
  return (await db.prepare(query).bind(...values).all<RowOf<Q>>()).results;
}

/** Execute a result-producing query and return its first row, or null. */
export function first<Q extends AnyQuery>(db: D1Database, query: Q & ExactQuery<Q> & ([RowOf<Q>] extends [never] ? never : unknown), ...values: NoInfer<ParamsOf<Q>>): Promise<RowOf<Q> | null> {
  return db.prepare(query).bind(...values).first<RowOf<Q>>();
}

/** Execute a query and retain D1's result metadata. */
export function run<Q extends AnyQuery>(db: D1Database, query: Q & ExactQuery<Q>, ...values: NoInfer<ParamsOf<Q>>): Promise<D1Result<RowOf<Q>>> {
  return db.prepare(query).bind(...values).run<RowOf<Q>>();
}
