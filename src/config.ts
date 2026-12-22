import { existsSync } from "node:fs";
import { basename, dirname, matchesGlob, relative, resolve } from "node:path";
import { createFilesMatcher, parseTsconfig } from "get-tsconfig";

export interface ConfigurationProblem {
  code: number;
  messageText: string;
  path: string[];
}

const invalid = (messageText: string, path: string[] = []): ReturnType<typeof migrationSetting> => ({ directory: "migrations", problem: { code: 2, messageText, path } });
const sqlAsTs = (pattern: string): string => pattern.replace(/\.sql$/, ".ts");

export function migrationSetting(options: unknown): { directory: string; problem?: ConfigurationProblem } {
  if (options === undefined) return { directory: "migrations" };
  if (options === null || typeof options !== "object" || Array.isArray(options)) return invalid('Options must be an object with an optional "migrations" directory.');
  for (const key of Object.keys(options)) if (key !== "migrations") return invalid(`Unknown option "${key}". The supported option is "migrations".`, [key]);
  if (!("migrations" in options)) return { directory: "migrations" };
  if (typeof options.migrations !== "string" || !options.migrations.trim()) return invalid('"migrations" must be a non-empty directory name.', ["migrations"]);
  return { directory: options.migrations };
}

/** A watcher needs a glob covering future migrations, not only today's imported files. */
export function watchProblem(configFileName: string, directory: string): ConfigurationProblem | undefined {
  // Protocol clients can supply virtual projects. Only the host can validate their discovery settings.
  if (!configFileName || !existsSync(configFileName)) return undefined;
  try {
    const config = parseTsconfig(configFileName);
    const root = dirname(configFileName);
    const includes = config.include ?? (config.files ? [] : ["**/*"]);
    const broad = includes.filter((pattern) => ["*", "*.sql", "**"].includes(basename(pattern)) || !/[.*?]/.test(basename(pattern)));
    const matcher = createFilesMatcher({ path: configFileName, config: { ...config, files: [], include: broad.map(sqlAsTs), exclude: [] } });
    const covered = matcher(resolve(directory, "migration.ts"));
    const excluded = (config.exclude ?? ["node_modules", "bower_components", "jspm_packages", ...(config.compilerOptions?.outDir ? [config.compilerOptions.outDir] : [])]).some((pattern) => {
      let absolute = resolve(root, pattern).replaceAll("\\", "/");
      if (!/[.*?]/.test(basename(absolute))) absolute += "/**/*";
      const name = basename(absolute);
      if (!name.includes("*") && !name.includes("?") && !name.endsWith(".sql")) return false;
      if (/\.[^*?./]+$/.test(name) && !name.endsWith(".sql")) return false;
      return matchesGlob(`${directory.replaceAll("\\", "/")}/`, `${dirname(absolute)}/`);
    });
    if (covered && !excluded) return undefined;
    const path = relative(root, directory).replaceAll("\\", "/") || ".";
    return { code: 3, path: [], messageText: `Migration discovery is not watchable. Add "${path}/*.sql" to tsconfig "include" and remove "exclude" patterns affecting that directory so new migrations invalidate unchanged queries.` };
  } catch (error) {
    return { code: 3, path: [], messageText: `Cannot resolve migration discovery from tsconfig: ${String(error)}` };
  }
}
