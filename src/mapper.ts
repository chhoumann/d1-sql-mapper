import { dirname, relative, resolve } from "node:path";
import { migrationSetting, watchProblem, type ConfigurationProblem } from "./config.ts";
import { analyze, type Problem } from "./analyze.ts";
import { loadDatabase, type Database } from "./migrations.ts";
import { serve } from "./rpc.ts";
import { migrationModule, queryModule } from "./virtual.ts";

/** https://www.typescriptlang.org/docs/handbook/content-mappers/implementation.html */
interface Project {
  directory: string;
  database: Database;
  problem?: ConfigurationProblem;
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

  openProject({ projectHandle, configFileName, options }: { projectHandle: string; configFileName: string; options?: unknown }) {
    const setting = migrationSetting(options);
    const directory = resolve(dirname(configFileName), setting.directory);
    const database = loadDatabase(directory);
    const problem = setting.problem ?? (database.unreadable ? { code: 4, path: ["migrations"], messageText: database.unreadable } : watchProblem(configFileName, directory));
    projects.set(projectHandle, { directory, database, ...(problem ? { problem } : {}) });
    return {
      configIdentity: `${database.identity}:${problem?.code ?? 0}:${problem?.messageText ?? ""}`,
      watchedFiles: [directory, ...database.migrations.map((m) => m.path)],
      optionDiagnostics: problem ? [problem] : [],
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
  if (project.problem) return placeholder(undefined);
  refresh();
  const { migrations, schema, failure, unreadable } = project.database;
  if (unreadable) return failed({ message: unreadable, start: 0, length: 0 }, content, 4);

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

function failed({ message, start, length }: Problem, content: string, code = CODE): object {
  const at = offsets(content);
  const from = Math.min(start, content.length);
  const to = Math.min(start + length, content.length);
  return { text: "export {};\n", extension: ".ts", diagnostics: [{ messageText: message, start: at(from), length: at(to) - at(from), code }] };
}

/** Converts string indices to offsets in the negotiated encoding. */
const offsets = (text: string) => (index: number): number => (encoding === "utf-16" ? index : Buffer.byteLength(text.slice(0, index)));

function specifier(from: string, to: string): string {
  const path = relative(dirname(from), to).replaceAll("\\", "/");
  return path.startsWith(".") ? path : `./${path}`;
}
