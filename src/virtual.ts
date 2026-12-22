import type { Analysis } from "./analyze.ts";
import type { Span } from "./infer.ts";
import { printParamType, printRowType } from "./types.ts";

type Segment = [virtualStart: number, virtualLength: number, originalStart: number, originalLength: number, kind: number];

export interface VirtualModule {
  text: string;
  mappings: Segment[];
}

/** Mapped as a unit. An editor never writes a rename through an atom, so renaming a row property cannot edit the SQL. */
const ATOM = 1;

const key = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));

/**
 * Makes TypeScript see that a query depends on the migrations: when a migration is added, removed or edited, it
 * rechecks the query and its callers. Each migration refers to the one before it, so a query refers only to the last.
 */
const dependOn = (specifier: string | undefined): string => (specifier === undefined ? "" : `import type {} from ${JSON.stringify(specifier)};\n`);

export function queryModule({ params, columns, start }: Analysis, lastMigration: string | undefined): VirtualModule {
  let text = `import type { Query, SqlValue } from "d1-sql-mapper";\n${dependOn(lastMigration)}declare const `;
  const mappings: Segment[] = [];
  const map = (virtual: string, span: Span) => {
    if (span.length) mappings.push([text.length, virtual.length, span.start, span.length, ATOM]);
    text += virtual;
  };
  map("query", start);
  text += ": Query<[";
  for (const [i, param] of params.entries()) {
    if (i) text += ", ";
    map(param.label, param.span);
    text += `: ${printParamType(param.type)}`;
  }
  text += "], ";
  if (columns.length) {
    text += "{\n";
    for (const column of columns) {
      text += "  ";
      map(key(column.name), column.span);
      text += `: ${printRowType(column.type)};\n`;
    }
    text += "}";
  } else {
    text += "never";
  }
  text += ">;\nexport default query;\n";
  return { text, mappings };
}

export const migrationModule = (version: string, previous: string | undefined): string =>
  `${dependOn(previous)}declare const sql: string;\nexport default sql;\nexport type Version = "${version}";\n`;
