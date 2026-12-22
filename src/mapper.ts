import { dirname, relative, resolve } from "node:path";
import { analyze, type Problem } from "./analyze.ts";
import { loadDatabase, type Database } from "./migrations.ts";
import { serve } from "./rpc.ts";
import { migrationModule, queryModule } from "./virtual.ts";

/** https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html */
interface Project {
  directory: string;
  database: Database;
}

const CODE = 1;
const projects = new Map<string, Project>();
let encoding: "utf-16" | "utf-8" = "utf-16";
let checked = false;

serve({
  initialize({ positionEncodings }: { positionEncodings: string[] }) {
    encoding = positionEncodings.includes("utf-16") ? "utf-16" : "utf-8";
    return { positionEncoding: encoding, diagnosticSource: "d1-sql" };
  },

  openProject({ projectHandle, configFileName, options }: { projectHandle: string; configFileName: string; options?: { migrations?: unknown } | null }) {
    const setting = options?.migrations ?? "migrations";
    const directory = resolve(dirname(configFileName), String(setting));
    const database = loadDatabase(directory);
    projects.set(projectHandle, { directory, database });
    const message = typeof setting === "string" ? database.unreadable : '"migrations" must be a directory name';
    return {
      configIdentity: database.identity,
      watchedFiles: [directory, ...database.migrations.map((m) => m.path)],
      optionDiagnostics: message ? [{ path: options?.migrations === undefined ? [] : ["migrations"], messageText: message, code: CODE }] : [],
    };
  },

  transform({ projectHandle, fileName, content }: { projectHandle: string; fileName: string; content: string }) {
    try {
      return transform(projectHandle, fileName, content);
    } catch (error) {
      // TypeScript stops using a mapper after a few failed requests, so a failure stays with its file.
      return failed({ message: `internal error: ${String(error)}`, start: 0, length: 0 }, content);
    }
  },

  closeProject({ projectHandle }: { projectHandle: string }) {
    projects.delete(projectHandle);
    return null;
  },
});

function transform(projectHandle: string, fileName: string, content: string): object {
  const project = projects.get(projectHandle);
  if (!project) throw new Error(`project ${projectHandle} is not open`);
  refresh();
  const { migrations, schema, failure, unreadable } = project.database;
  if (unreadable) return placeholder(undefined); // Reported in tsconfig.json, which an error in this file would hide.

  const path = resolve(fileName);
  const position = migrations.findIndex((m) => m.path === path);
  if (position >= 0) {
    const migration = migrations[position]!;
    if (failure?.migration === migration) return failed(failure, content);
    const previous = migrations[position - 1];
    return { text: migrationModule(migration.version, previous && `./${previous.name}`), extension: ".ts" };
  }

  const last = migrations.at(-1);
  const lastMigration = last && specifier(fileName, last.path);
  if (failure) return placeholder(lastMigration); // Reported in the migration, which this keeps in the program.
  const analysis = analyze(content, schema);
  if ("message" in analysis) return failed(analysis, content);
  const { text, mappings } = queryModule(analysis, lastMigration);
  const original = offsets(content);
  const virtual = offsets(text);
  return {
    text,
    extension: ".ts",
    mappings: mappings.map(([vs, vl, os, ol, kind]) => [virtual(vs), virtual(vs + vl) - virtual(vs), original(os), original(os + ol) - original(os), kind]),
  };
}

/** Stands for a query while the schema is broken and the cause is reported elsewhere. */
const placeholder = (lastMigration: string | undefined): object => ({ ...queryModule({ params: [], columns: [], start: { start: 0, length: 0 } }, lastMigration), extension: ".ts" });

/**
 * TypeScript transforms every query again after a migration is added, but reopens the project only when a file it was
 * told about changes. One look at the directory serves all requests that arrive together.
 */
function refresh(): void {
  if (checked) return;
  checked = true;
  setImmediate(() => (checked = false));
  for (const project of projects.values()) project.database = loadDatabase(project.directory, project.database);
}

function failed({ message, start, length }: Problem, content: string): object {
  const at = offsets(content);
  const from = Math.min(start, content.length);
  const to = Math.min(start + length, content.length);
  return { text: "export {};\n", extension: ".ts", diagnostics: [{ messageText: message, start: at(from), length: at(to) - at(from), code: CODE }] };
}

/** Converts string indices to offsets in the negotiated encoding. */
const offsets = (text: string) => (index: number): number => (encoding === "utf-16" ? index : Buffer.byteLength(text.slice(0, index)));

function specifier(from: string, to: string): string {
  const path = relative(dirname(from), to).replaceAll("\\", "/");
  return path.startsWith(".") ? path : `./${path}`;
}
