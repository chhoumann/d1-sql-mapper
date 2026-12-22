import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";

export const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const typescript = require.resolve("typescript/package.json");
/** The compiler itself rather than its launcher, so that a watcher can be stopped. */
export const TSC = join(dirname(createRequire(typescript).resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`)), "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
const TYPES = join(ROOT, "example/node_modules/@cloudflare");

export interface Output {
  exit: number | null;
  text: string;
}

export function run(command: string, args: readonly string[], cwd: string, env = process.env): Promise<Output> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    child.on("error", fail);
    child.on("close", (exit) => done({ exit, text: text.trim() }));
  });
}

const directories: string[] = [];
afterAll(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

export function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "d1-sql-mapper-")));
  directories.push(directory);
  return directory;
}

/** A copy of the example Worker, with the mapper linked into it. */
export class Project {
  readonly directory = temporaryDirectory();

  constructor(files: Record<string, string> = {}, { linkMapper = true, compilerOptions = {}, ...config }: { linkMapper?: boolean; compilerOptions?: object; include?: string[]; contentMappers?: object[] } = {}) {
    for (const path of ["src", "migrations"]) cpSync(join(ROOT, "example", path), join(this.directory, path), { recursive: true });
    const base = JSON.parse(readFileSync(join(ROOT, "example/tsconfig.json"), "utf8")) as { compilerOptions: object };
    this.write("tsconfig.json", JSON.stringify({ ...base, ...config, compilerOptions: { ...base.compilerOptions, ...compilerOptions } }));
    mkdirSync(join(this.directory, "node_modules"));
    symlinkSync(TYPES, join(this.directory, "node_modules/@cloudflare"), "junction");
    if (linkMapper) symlinkSync(ROOT, join(this.directory, "node_modules/d1-sql-mapper"), "junction");
    for (const [path, text] of Object.entries(files)) this.write(path, text);
  }

  path(path: string): string {
    return join(this.directory, path);
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(this.path(path)), { recursive: true });
    writeFileSync(this.path(path), text);
  }

  tsc(...args: string[]): Promise<Output> {
    return run(TSC, [...args, "--pretty", "false", "--runExternalCode"], this.directory);
  }
}

/** `(line,column)` of `needle` in `text`, as TypeScript prints it. */
export function at(text: string, needle: string): string {
  const index = text.indexOf(needle);
  if (index < 0) throw new Error(`${needle} is not in the text`);
  const lines = text.slice(0, index).split("\n");
  return `(${lines.length},${lines.at(-1)!.length + 1})`;
}
