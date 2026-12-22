import { ANY, BLOB, NUM, TEXT, type SqlType } from "./types.ts";

interface SqlFunction {
  /** What each argument accepts. The last entry repeats. */
  accepts: readonly number[];
  /** `nonEmpty` is true when an aggregate is certain to see at least one row. */
  result(args: readonly SqlType[], nonEmpty: boolean): SqlType;
  /** NULL in any argument makes the result NULL, so a non-NULL result proves every argument was not NULL. */
  strict?: true;
  aggregate?: true;
}

const anyNull = (args: readonly SqlType[]) => args.some((a) => a.nullable);

const strict = (kinds: number, ...accepts: number[]): SqlFunction => ({ accepts, strict: true, result: (args) => ({ kinds, nullable: anyNull(args) }) });
const never = (kinds: number, ...accepts: number[]): SqlFunction => ({ accepts, result: () => ({ kinds, nullable: false }) });
const maybe = (kinds: number, ...accepts: number[]): SqlFunction => ({ accepts, result: () => ({ kinds, nullable: true }) });
/** NULL for text that is not a number. */
const numeric: SqlFunction = { accepts: [NUM], result: (args) => ({ kinds: NUM, nullable: args.some((a) => a.nullable || a.kinds !== NUM) }) };
const aggregate = (kinds: number, ...accepts: number[]): SqlFunction => ({
  accepts,
  aggregate: true,
  result: ([arg], nonEmpty) => ({ kinds, nullable: !nonEmpty || !arg || arg.nullable }),
});
const collect = (kinds: number): SqlFunction => ({ ...never(kinds, ANY), aggregate: true });
const offset: SqlFunction = { accepts: [ANY, NUM, ANY], result: ([value, , fallback]) => ({ kinds: (value?.kinds ?? ANY) | (fallback?.kinds ?? 0), nullable: true }) };
const same: SqlFunction = { accepts: [ANY], result: ([value]) => value ?? { kinds: ANY, nullable: true } };
const extreme: SqlFunction = {
  accepts: [ANY],
  result: (args, nonEmpty) => ({ kinds: args.reduce((kinds, a) => kinds | a.kinds, 0), nullable: anyNull(args) || (args.length === 1 && !nonEmpty) }),
};
const slice: SqlFunction = {
  accepts: [TEXT, NUM],
  strict: true,
  // An empty blob slices to NULL.
  result: (args) => {
    const kinds = args[0]?.kinds ?? ANY;
    return { kinds: (kinds & BLOB) | (kinds & (NUM | TEXT) ? TEXT : 0), nullable: anyNull(args) || (kinds & BLOB) !== 0 };
  },
};
const replace: SqlFunction = {
  accepts: [TEXT],
  strict: true,
  // An empty pattern returns the first argument unchanged.
  result: (args) => ({ kinds: TEXT | (args[0]?.kinds ?? ANY), nullable: anyNull(args) }),
};
const extract: SqlFunction = { accepts: [TEXT], result: (args) => ({ kinds: args.length > 2 ? TEXT : NUM | TEXT, nullable: true }) };

/**
 * Every function D1 lets a query call, with its result type. A function that is missing here is refused by D1:
 * https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B (ALLOWED_SQLITE_FUNCTIONS)
 * `coalesce`, `ifnull`, `iif` and `nullif` are typed in infer.ts, because their arguments depend on each other.
 */
export const FUNCTIONS: ReadonlyMap<string, SqlFunction> = new Map(Object.entries({
  abs: strict(NUM, NUM),
  changes: never(NUM),
  char: never(TEXT, NUM),
  coalesce: same,
  concat: never(TEXT, TEXT),
  concat_ws: { accepts: [TEXT], result: ([separator]) => ({ kinds: TEXT, nullable: separator?.nullable ?? true }) },
  format: maybe(TEXT, TEXT, ANY), // An empty result is NULL.
  glob: strict(NUM, TEXT),
  hex: never(TEXT, ANY),
  ifnull: same,
  iif: same,
  instr: strict(NUM, TEXT),
  last_insert_rowid: never(NUM),
  length: strict(NUM, TEXT),
  like: strict(NUM, TEXT),
  likelihood: same,
  likely: same,
  load_extension: maybe(ANY, TEXT),
  lower: strict(TEXT, TEXT),
  ltrim: strict(TEXT, TEXT),
  max_scalar: extreme,
  min_scalar: extreme,
  nullif: same,
  octet_length: strict(NUM, ANY),
  printf: maybe(TEXT, TEXT, ANY),
  quote: never(TEXT, ANY),
  random: never(NUM),
  randomblob: never(BLOB, NUM),
  replace,
  round: strict(NUM, NUM),
  rtrim: strict(TEXT, TEXT),
  sign: numeric,
  soundex: never(TEXT, TEXT),
  substr: slice,
  substring: slice,
  total_changes: never(NUM),
  trim: strict(TEXT, TEXT),
  typeof: never(TEXT, ANY),
  unhex: maybe(BLOB, TEXT),
  unicode: maybe(NUM, TEXT),
  unlikely: same,
  upper: strict(TEXT, TEXT),
  zeroblob: never(BLOB, NUM),

  date: maybe(TEXT, NUM | TEXT, TEXT),
  time: maybe(TEXT, NUM | TEXT, TEXT),
  datetime: maybe(TEXT, NUM | TEXT, TEXT),
  julianday: maybe(NUM, NUM | TEXT, TEXT),
  unixepoch: maybe(NUM, NUM | TEXT, TEXT),
  strftime: maybe(TEXT, TEXT, NUM | TEXT, TEXT),
  timediff: maybe(TEXT, NUM | TEXT),
  current_date: never(TEXT),
  current_time: never(TEXT),
  current_timestamp: never(TEXT),

  avg: aggregate(NUM, NUM),
  count: collect(NUM),
  group_concat: aggregate(TEXT, ANY, TEXT),
  max: extreme,
  min: extreme,
  string_agg: aggregate(TEXT, ANY, TEXT),
  sum: aggregate(NUM, NUM),
  total: collect(NUM),

  row_number: never(NUM),
  rank: never(NUM),
  dense_rank: never(NUM),
  percent_rank: never(NUM),
  cume_dist: never(NUM),
  ntile: never(NUM, NUM),
  lag: offset,
  lead: offset,
  first_value: offset,
  last_value: offset,
  nth_value: offset,

  ceil: numeric,
  floor: numeric,
  trunc: numeric,
  pi: never(NUM),
  // Outside their domain these return NULL.
  ...Object.fromEntries(
    ["acos", "acosh", "asin", "asinh", "atan", "atan2", "atanh", "cos", "cosh", "degrees", "exp", "ln", "log", "log2", "mod", "pow", "radians", "sin", "sinh", "sqrt", "tan", "tanh"].map((name) => [name, maybe(NUM, NUM)]),
  ),

  json: strict(TEXT, TEXT),
  jsonb: strict(BLOB, TEXT),
  json_array: never(TEXT, ANY),
  jsonb_array: never(BLOB, ANY),
  json_array_length: maybe(NUM, TEXT),
  json_extract: extract,
  jsonb_extract: maybe(ANY, TEXT),
  "->": maybe(TEXT, TEXT, NUM | TEXT),
  "->>": maybe(NUM | TEXT, TEXT, NUM | TEXT),
  json_insert: maybe(TEXT, TEXT, ANY),
  jsonb_insert: maybe(BLOB, TEXT, ANY),
  json_object: never(TEXT, ANY),
  jsonb_object: never(BLOB, ANY),
  json_patch: maybe(TEXT, TEXT),
  jsonb_patch: maybe(BLOB, TEXT),
  json_remove: maybe(TEXT, TEXT),
  jsonb_remove: maybe(BLOB, TEXT),
  json_replace: maybe(TEXT, TEXT, ANY),
  jsonb_replace: maybe(BLOB, TEXT, ANY),
  json_set: maybe(TEXT, TEXT, ANY),
  jsonb_set: maybe(BLOB, TEXT, ANY),
  json_type: maybe(TEXT, TEXT),
  json_valid: strict(NUM, TEXT, NUM),
  json_quote: never(TEXT, ANY),
  json_group_array: collect(TEXT),
  jsonb_group_array: collect(BLOB),
  json_group_object: collect(TEXT),
  jsonb_group_object: collect(BLOB),
  json_each: maybe(ANY, TEXT),
  json_tree: maybe(ANY, TEXT),

  match: maybe(NUM, TEXT),
  highlight: maybe(TEXT, ANY),
  bm25: maybe(NUM, ANY),
  snippet: maybe(TEXT, ANY),
  rtreecheck: maybe(TEXT, TEXT),
}));

/** `min` and `max` aggregate only with one argument. */
export const isAggregate = (name: string, argCount: number): boolean =>
  FUNCTIONS.get(name)?.aggregate === true || ((name === "min" || name === "max") && argCount === 1);

/** The date functions return NULL only for input they cannot read, which can be settled when every argument is a literal. */
export const DATE_FUNCTIONS: ReadonlySet<string> = new Set(["date", "time", "datetime", "julianday", "unixepoch", "strftime", "timediff"]);
