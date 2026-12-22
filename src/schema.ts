import { constants, DatabaseSync } from "node:sqlite";
import { FUNCTIONS } from "./functions.ts";
import { fold, kindsOfDeclaredType, UNKNOWN, type SqlType } from "./types.ts";

interface TableColumn {
  name: string;
  type: SqlType;
  /** Returned by `SELECT *`, and filled by an INSERT that names no columns. */
  visible: boolean;
  insertable: boolean;
  /** An INTEGER PRIMARY KEY, where inserting NULL assigns the next id. */
  autoKey: boolean;
}

export interface Table {
  columns: TableColumn[];
  hasRowid: boolean;
  /** Set for a view. Its columns are inferred from this statement. */
  viewSql?: string;
}

export interface ResultColumn {
  name: string;
  table: string | null;
  column: string | null;
}

/** D1 refuses these in a query. */
const REFUSED = new Set<number>([constants.SQLITE_TRANSACTION, constants.SQLITE_SAVEPOINT, constants.SQLITE_ATTACH, constants.SQLITE_DETACH]);
const ROWID_NAMES = ["rowid", "_rowid_", "oid"];

/** An in-memory SQLite database that holds the migrated schema and prepares queries under D1's rules. */
export class Schema {
  readonly #db: DatabaseSync;
  readonly #tables = new Map<string, Table | undefined>();

  constructor() {
    this.#db = new DatabaseSync(":memory:", {
      enableDoubleQuotedStringLiterals: true, // As D1 is built. checkNames() reports the ones in queries.
      limits: { attach: 0 }, // Keeps ATTACH and VACUUM INTO in a migration from writing files.
    });
  }

  migrate(sql: string): void {
    this.#db.exec(sql);
  }

  /** https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c%2B%2B (setupSecurity) */
  applyQueryLimits(): void {
    Object.assign(this.#db.limits, { sqlLength: 100_000, column: 100, exprDepth: 100, compoundSelect: 5, functionArg: 127, variableNumber: 100 });
  }

  /** Compiles a statement without running it. Returns its result columns, or SQLite's error message. */
  describe(sql: string): ResultColumn[] | string {
    this.#db.setAuthorizer((action, _table, name) => {
      const refused = REFUSED.has(action) || (action === constants.SQLITE_FUNCTION && !FUNCTIONS.has(fold(name ?? "")));
      return refused ? constants.SQLITE_DENY : constants.SQLITE_OK;
    });
    try {
      return this.#db.prepare(sql).columns();
    } catch (error) {
      return (error as Error).message;
    } finally {
      this.#db.setAuthorizer(null);
    }
  }

  errorOf(sql: string): string | undefined {
    const described = this.describe(sql);
    return typeof described === "string" ? described : undefined;
  }

  /** Whether an expression over literals alone is NULL. */
  isNull(expression: string): boolean {
    return this.#db.prepare(`SELECT (${expression}) IS NULL AS is_null`).get()?.["is_null"] === 1;
  }

  table(name: string): Table | undefined {
    const key = fold(name);
    if (!this.#tables.has(key)) this.#tables.set(key, this.#load(key));
    return this.#tables.get(key);
  }

  #load(name: string): Table | undefined {
    const info = this.#db.prepare("SELECT name, type, \"notnull\" AS required, hidden FROM pragma_table_xinfo(?)").all(name) as { name: string; type: string; required: number; hidden: number }[];
    if (!info.length) return undefined;
    const source = this.#db.prepare("SELECT type, sql FROM sqlite_schema WHERE name = ? COLLATE NOCASE AND type IN ('table', 'view')").get(name) as { type: string; sql: string } | undefined;
    const alias = source?.type === "view" ? undefined : this.#rowidAlias(name, info.map((c) => fold(c.name)));
    return {
      hasRowid: alias !== undefined,
      ...(source?.type === "view" ? { viewSql: source.sql } : {}),
      columns: info.map((c) => {
        const autoKey = alias === fold(c.name);
        return {
          name: c.name,
          type: { kinds: kindsOfDeclaredType(c.type), nullable: !c.required && !autoKey },
          visible: c.hidden !== 1,
          insertable: c.hidden === 0,
          autoKey,
        };
      }),
    };
  }

  /** The column that SQLite itself resolves `rowid` to, "" when there is none, or undefined without a rowid. */
  #rowidAlias(table: string, columns: string[]): string | undefined {
    const rowid = ROWID_NAMES.find((name) => !columns.includes(name));
    if (!rowid) return "";
    try {
      const column = fold(this.#db.prepare(`SELECT ${rowid} FROM "${table.replaceAll('"', '""')}"`).columns()[0]?.column ?? "");
      return columns.includes(column) ? column : "";
    } catch {
      return undefined; // WITHOUT ROWID
    }
  }

  /** Columns of a table-valued function, whose types SQLite does not describe. */
  functionColumns(call: string): TableColumn[] {
    return this.#db.prepare(`SELECT * FROM ${call}`).columns().map(({ name }) => ({ name, type: UNKNOWN, visible: true, insertable: false, autoKey: false }));
  }
}
