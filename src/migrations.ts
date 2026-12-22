import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseStmt, tokenize } from "sqlite3-parser";
import { locate, type Problem } from "./analyze.ts";
import { Schema } from "./schema.ts";

interface Migration {
  path: string;
  name: string;
  sql: string;
  /** Changes with this migration and every one before it. */
  version: string;
}

export interface Database {
  /** Changes with the mapper, the SQLite it runs on, and the name, order or content of any migration. */
  identity: string;
  migrations: Migration[];
  schema: Schema;
  failure?: Problem & { migration: Migration };
  /** The migrations directory cannot be read. */
  unreadable?: string;
}

const hash = (...parts: (string | Buffer)[]): string => {
  const sha = createHash("sha256");
  for (const part of parts) sha.update(`${part.length}:`).update(part);
  return sha.digest("hex");
};

// Read once: a rebuilt file does not change the code that is already running.
const MAPPER = hash(readFileSync(import.meta.filename), process.versions["sqlite"] ?? "");

/** Reads and replays the migrations, or returns `current` when nothing changed. */
export function loadDatabase(directory: string, current?: Database): Database {
  const listed = listMigrations(directory);
  let unreadable = listed.unreadable;
  const migrations: Migration[] = [];
  let version = MAPPER;
  for (const name of listed.names) {
    const path = join(directory, name);
    let sql = "";
    try {
      sql = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    } catch (error) {
      unreadable = `Cannot read migration "${name}". Check the path and file permissions: ${(error as Error).message}`;
    }
    version = hash(version, name, sql);
    migrations.push({ path, name, sql, version });
  }
  const identity = hash(directory, version, unreadable ?? "");
  if (current?.identity === identity) return current;

  const schema = new Schema();
  const failure = unreadable ? undefined : replay(migrations, schema);
  schema.applyQueryLimits();
  return { identity, migrations, schema, ...(failure ? { failure } : {}), ...(unreadable ? { unreadable } : {}) };
}

/** The files `wrangler d1 migrations apply` runs, in its order: by leading number, then by name. */
function listMigrations(directory: string): { names: string[]; unreadable?: string } {
  try {
    const names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".sql") && !entry.name.startsWith("."))
      .map((entry) => entry.name);
    return { names: names.toSorted((a, b) => leadingNumber(a) - leadingNumber(b) || (a < b ? -1 : 1)) };
  } catch (error) {
    return { names: [], unreadable: (error as Error).message };
  }
}

function leadingNumber(name: string): number {
  const number = parseInt(name, 10);
  return Number.isNaN(number) ? Number.MAX_VALUE : number;
}

function replay(migrations: readonly Migration[], schema: Schema): Database["failure"] {
  for (const [i, migration] of migrations.entries()) {
    try {
      schema.migrate(migration.sql);
    } catch (error) {
      return { migration, ...findFailure(migrations.slice(0, i), migration, (error as Error).message) };
    }
  }
  return undefined;
}

/** Runs a failed migration again one statement at a time, to point at the statement that fails. */
function findFailure(earlier: readonly Migration[], { sql }: Migration, message: string): Problem {
  const schema = new Schema();
  for (const migration of earlier) schema.migrate(migration.sql);
  for (let start = 0; start < sql.length; ) {
    const parsed = parseStmt(sql.slice(start), { allowTrailing: true });
    const end = parsed.status === "ok" && parsed.tail > 0 ? start + parsed.tail : sql.length;
    const statement = sql.slice(start, end);
    try {
      schema.migrate(statement);
    } catch (error) {
      const own = (error as Error).message;
      const at = locate(statement, own, [...tokenize(statement)], schema);
      return { message: own, start: start + at.start, length: at.length };
    }
    start = end;
  }
  return { message, start: 0, length: sql.length };
}
