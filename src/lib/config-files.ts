import { basename, dirname, join, sep } from "node:path";
import { isMiseConfigFile } from "./env";
import {
  defaultConfigFilename,
  globalConfigDir,
  globalConfigFileOverride,
  listConfigFiles,
  MiseConfigFile,
} from "./mise";
import { configRoot } from "./projects";

/** The file `mise settings set/unset` and `mise set --global` write. */
export function globalConfigFile(): string {
  return globalConfigFileOverride() ?? join(globalConfigDir(), "config.toml");
}

export function isGlobalConfig(source?: string): boolean {
  if (!source) return true;
  if (source === globalConfigFileOverride()) return true;
  // anchored to the global folder, so a project's own .config/mise/config.toml is not mistaken for it
  return source.startsWith(globalConfigDir() + sep);
}

const MISE_TOML = /^\.?mise(\.[^/\\]+)?\.toml$/;

/**
 * The file mise writes for a project (`mise set`, `mise settings set --local`, `mise tasks add`): the
 * lowest-precedence config file in the nearest folder that has one, else a new `mise.toml` (or the name in
 * MISE_DEFAULT_CONFIG_FILENAME) in the folder itself.
 * So in a subfolder without a config of its own, mise edits the parent's mise.toml.
 * See https://mise.jdx.dev/configuration.html#target-file-for-write-operations
 *
 * `configs` is `mise config ls` for the folder, highest precedence first.
 */
export function projectWriteTarget(cwd: string, configs: MiseConfigFile[]): string {
  // `mise config ls` also lists env files loaded with env._.file
  const project = configs.filter((f) => isMiseConfigFile(f.path) && !isGlobalConfig(f.path));
  for (let dir = cwd; ; dir = dirname(dir)) {
    // a mise.toml-style file directly in the folder counts too, for a project such as /work/.config;
    // a bare config.toml there (as in /work/.mise) belongs to the parent folder
    const own = project.filter(
      (f) => configRoot(f.path) === dir || (dirname(f.path) === dir && MISE_TOML.test(basename(f.path))),
    );
    if (own.length > 0) return own[own.length - 1].path;
    if (dirname(dir) === dir) break;
  }
  return join(cwd, defaultConfigFilename());
}

export interface WriteTarget {
  /** the file the next project write goes to */
  path: string;
  /** the project's config files, highest precedence first */
  configs: MiseConfigFile[];
}

export async function loadWriteTarget(cwd: string): Promise<WriteTarget> {
  const configs = await listConfigFiles(cwd);
  return { path: projectWriteTarget(cwd, configs), configs };
}

/**
 * The config file that keeps a value from taking effect after it is written to `target`: `source` when it is
 * a different file that mise reads with higher precedence, else undefined.
 */
export function shadowingSource(source: string | undefined, target: string, configs: MiseConfigFile[]) {
  if (!source || source === target) return undefined;
  const rank = (path: string) => configs.findIndex((f) => f.path === path);
  const s = rank(source);
  const t = rank(target);
  // a target that is not listed yet is a new project mise.toml, which outranks the global config files
  return s !== -1 && t !== -1 && s < t ? source : undefined;
}
