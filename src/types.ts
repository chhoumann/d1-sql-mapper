/** The JavaScript kinds a SQL value can have once D1 returns it, as a bit set. */
export const NUM = 1;
export const TEXT = 2;
export const BLOB = 4;
export const ANY = 7;

export interface SqlType {
  kinds: number;
  nullable: boolean;
}

export const UNKNOWN: SqlType = { kinds: ANY, nullable: true };

export const union = (types: readonly SqlType[]): SqlType => ({
  kinds: types.reduce((kinds, t) => kinds | t.kinds, 0),
  nullable: types.some((t) => t.nullable),
});

/** SQLite folds only ASCII letters when it compares names. */
export const fold = (name: string): string => (/[\u0080-\uffff]/.test(name) ? name.replace(/[A-Z]/g, (c) => c.toLowerCase()) : name.toLowerCase());

/** https://www.sqlite.org/datatype3.html#determination_of_column_affinity */
export function kindsOfDeclaredType(declared: string): number {
  const type = declared.toUpperCase();
  if (type.includes("INT")) return NUM;
  if (/CHAR|CLOB|TEXT/.test(type)) return TEXT;
  if (type.includes("BLOB")) return BLOB;
  if (type === "" || type === "ANY") return ANY;
  if (/REAL|FLOA|DOUB/.test(type)) return NUM;
  return NUM | TEXT; // NUMERIC affinity keeps text it cannot convert, such as a DATETIME.
}

const names = (kinds: number, blob: string): string[] =>
  [kinds & TEXT ? "string" : "", kinds & NUM ? "number" : "", kinds & BLOB ? blob : ""].filter(Boolean);

export function printRowType({ kinds, nullable }: SqlType): string {
  if (kinds === ANY) return "unknown";
  return [...names(kinds, "number[]"), ...(nullable || !kinds ? ["null"] : [])].join(" | ");
}

export function printParamType({ kinds, nullable }: SqlType): string {
  if (kinds === ANY) return nullable ? "SqlValue" : "NonNullable<SqlValue>";
  return [...names(kinds, "ArrayBuffer | Uint8Array"), ...(nullable ? ["null"] : [])].join(" | ");
}
