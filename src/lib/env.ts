import { basename, delimiter, dirname, join, sep } from "node:path";
import { homedir } from "node:os";
import { defaultConfigFilename, globalConfigDir, globalConfigFileOverride, MiseEnvEntry, runMise } from "./mise";

export const MASK = "••••••";

export type EnvGroup = "config" | "tools" | "other";

export function isPathKey(name: string): boolean {
  return process.platform === "win32" ? name.toLowerCase() === "path" : name === "PATH";
}

/** A source is a real config file path when mise reports a non-empty one. */
export function hasSourceFile(entry: MiseEnvEntry): entry is MiseEnvEntry & { source: string } {
  return Boolean(entry.source);
}

/**
 * Whether a variable's source is a mise config file, which `mise unset --file` can edit, rather than an env file
 * loaded with `env._.file` (.env, JSON, YAML or TOML). `mise config ls` lists both kinds, so tell them apart by
 * name and place: mise reads `config*.toml` only inside a `mise` or `.mise` folder or the global config folder,
 * so a project's own `config.production.toml` is an env file. A file named like MISE_DEFAULT_CONFIG_FILENAME
 * (e.g. `project.toml`) is a mise config wherever mise finds it.
 */
export function isMiseConfigFile(path: string): boolean {
  const name = basename(path);
  const folder = basename(dirname(path));
  return (
    /^\.?mise(\.[^/\\]+)?\.toml$/.test(name) ||
    (/^config(\.[^/\\]+)?\.toml$/.test(name) &&
      (folder === "mise" || folder === ".mise" || dirname(path) === globalConfigDir())) ||
    (basename(dirname(path)) === "conf.d" && name.endsWith(".toml")) ||
    name === defaultConfigFilename() ||
    path === globalConfigFileOverride()
  );
}

export function envGroup(entry: MiseEnvEntry): EnvGroup {
  if (entry.tool) return "tools";
  if (entry.source) return "config";
  return "other";
}

/**
 * `export KEY="value"` with the characters that are special inside double quotes escaped.
 * Newlines stay literal: a shell keeps them inside double quotes, while `\n` would stay a backslash and an n.
 * On Windows it is a PowerShell assignment, `$env:KEY = 'value'`, where only `'` is special (doubled).
 */
export function toExport(name: string, value: string): string {
  if (process.platform === "win32") return `$env:${name} = '${value.replace(/'/g, "''")}'`;
  const escaped = value.replace(/[\\"$`]/g, "\\$&");
  return `export ${name}="${escaped}"`;
}

export function splitPath(value: string): string[] {
  return value.split(delimiter).filter(Boolean);
}

/** True for directories inside mise's installs directory. */
export function isMiseInstallPath(path: string): boolean {
  const dataDir = process.env.MISE_DATA_DIR ?? join(homedir(), ".local", "share", "mise");
  return path.startsWith(join(dataDir, "installs") + sep) || path.includes(`${sep}mise${sep}installs${sep}`);
}

export interface SetEnvOptions {
  name: string;
  value: string;
  /** the config file to write; omit for the global config */
  file?: string;
  cwd?: string;
}

export async function setEnvVar({ name, value, file, cwd }: SetEnvOptions): Promise<void> {
  await runMise(["set", ...(file ? ["--file", file] : ["--global"]), `${name}=${value}`], { cwd });
}

/** Remove a variable from the config file that defines it. */
export async function unsetEnvVar(name: string, sourceFile: string, cwd?: string): Promise<void> {
  await runMise(["unset", "--file", sourceFile, name], { cwd });
}
