import { existsSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  DAEMON_ENV,
  daemonAction,
  expandHome,
  globalConfigDir,
  listConfigFiles,
  listDaemons,
  MiseDaemon,
  runMise,
  runMiseJson,
} from "./mise";

export interface DaemonGroup {
  name: string;
  /** daemon names (or qualified ids) the group lists */
  members: string[];
}

/**
 * Reads the `daemon_groups` table `mise config get` prints for one file: `name = ["a", "b"]`, or a
 * `[name]` table with `daemons = [...]`. mise normalizes the file, so no comments or odd quoting remain.
 */
export function parseDaemonGroups(text: string): DaemonGroup[] {
  const groups: DaemonGroup[] = [];
  const strings = (list: string) => [...list.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
  const unquote = (name: string) => name.trim().replace(/^"|"$/g, "");
  // cut the text into the part before the first `[table]` (the `name = [...]` groups) and one part per table
  const sections: { header?: string; body: string[] }[] = [{ body: [] }];
  for (const line of text.split("\n")) {
    const header = line.match(/^\[([^\]\n]+)\]\s*$/);
    if (header) sections.push({ header: header[1], body: [] });
    else sections.at(-1)?.body.push(line);
  }
  for (const { header, body } of sections) {
    const part = body.join("\n");
    if (header === undefined) {
      for (const m of part.matchAll(/^([\w.-]+|"[^"]+")\s*=\s*\[([^\]]*)\]/gm)) {
        groups.push({ name: unquote(m[1]), members: strings(m[2]) });
      }
    } else {
      // a `[name]` table is one group
      const daemons = part.match(/^daemons\s*=\s*\[([^\]]*)\]/m);
      if (daemons) groups.push({ name: unquote(header), members: strings(daemons[1]) });
    }
  }
  return groups;
}

/**
 * The `[daemon_groups]` of the project's config files. A group of the same name in several files
 * (a parent folder and the project) gets the members of all of them, as `mise daemons start --group` does.
 */
export async function listDaemonGroups(cwd: string): Promise<DaemonGroup[]> {
  const files = (await listConfigFiles(cwd)).map((f) => f.path).filter((p) => p.endsWith(".toml"));
  const merged = new Map<string, Set<string>>();
  const results = await Promise.all(
    files.map((file) =>
      // a file without the table makes `config get` fail, which is not a problem
      runMise(["config", "get", "--file", file, "daemon_groups"], { cwd }).then(
        (out) => parseDaemonGroups(out),
        (error: Error) => (/not found|no such key|no value/i.test(error.message) ? [] : Promise.reject(error)),
      ),
    ),
  );
  for (const group of results.flat()) {
    const members = merged.get(group.name) ?? new Set<string>();
    group.members.forEach((m) => members.add(m));
    merged.set(group.name, members);
  }
  return [...merged].map(([name, members]) => ({ name, members: [...members] }));
}

/** Whether a daemon is listed by a group, by its short name or its qualified id. */
export function inGroup(group: DaemonGroup, daemon: MiseDaemon): boolean {
  return group.members.includes(daemon.name) || group.members.includes(daemon.id);
}

export const daemonGroupAction = (action: "start" | "stop" | "restart", cwd: string, group: string) =>
  daemonAction(action, cwd, { group });

export function isRunningStatus(status: string): boolean {
  return /running|up|ready|start/i.test(status);
}

export function isFailedStatus(status: string): boolean {
  return /fail|error|crash/i.test(status);
}

// ---------- pitchfork ----------

/**
 * mise runs daemons under pitchfork and installs it itself the first time a daemon starts, but does not
 * activate it. The newest installed version is used; `undefined` means none was installed yet.
 */
export async function findPitchfork(): Promise<string | undefined> {
  const installed = await runMiseJson<{ version: string; installed?: boolean }[]>(["ls", "--installed", "pitchfork"]);
  const versions = installed.filter((i) => i.installed !== false).map((i) => i.version);
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return versions.at(-1);
}

async function runPitchfork(version: string, args: string[], cwd: string): Promise<string> {
  // never start the supervisor from a read or a toggle
  return runMise(["exec", `pitchfork@${version}`, "--", "pitchfork", ...args], { cwd, env: DAEMON_ENV });
}

export interface PitchforkDaemon {
  id: string;
  status: string;
  disabled: boolean;
  error: string | null;
}

export interface SupervisorInfo {
  /** `pitchfork` is installed, so daemons can be disabled and the dashboard opened */
  installed: boolean;
  /** the supervisor answers; without it nothing is known about disabled daemons or failures */
  up: boolean;
  /** what pitchfork reports per daemon id */
  daemons: Map<string, PitchforkDaemon>;
  /** address of the web UI, when the supervisor serves it */
  webUi?: string;
}

/** What the supervisor knows. Never starts it. */
export async function getSupervisorInfo(cwd: string): Promise<SupervisorInfo> {
  const none: SupervisorInfo = { installed: false, up: false, daemons: new Map() };
  const version = await findPitchfork().catch(() => undefined);
  if (!version) return none;
  const status = await runPitchfork(version, ["supervisor", "status", "--json"], cwd)
    .then((out) => JSON.parse(out) as { status?: string; web_ui?: string | null })
    .catch(() => undefined);
  if (status?.status !== "up") return { ...none, installed: true };
  const list = await runPitchfork(version, ["list", "--json"], cwd)
    .then((out) => JSON.parse(out) as PitchforkDaemon[])
    .catch(() => undefined);
  return {
    installed: true,
    up: list !== undefined,
    daemons: new Map((list ?? []).map((d) => [d.id, d])),
    webUi: status.web_ui ?? undefined,
  };
}

export async function setDaemonEnabled(cwd: string, id: string, enabled: boolean): Promise<void> {
  const version = await findPitchfork();
  if (!version) throw new Error("pitchfork is not installed yet. Start a daemon once and mise installs it.");
  try {
    await runPitchfork(version, [enabled ? "enable" : "disable", id], cwd);
  } catch (error) {
    if (/not found/i.test((error as Error).message)) {
      throw new Error("The supervisor does not know this daemon yet. Start it once first.");
    }
    throw error;
  }
}

// ---------- data ----------

/** Where mise keeps its own state and data: the env override, else the XDG folder, else the default. */
function miseFolder(override: string, xdg: string, fallback: string[]): string {
  const set = process.env[override]?.trim();
  if (set) return resolve(expandHome(set));
  const base = process.env[xdg]?.trim();
  return base ? join(resolve(expandHome(base)), "mise") : join(homedir(), ...fallback, "mise");
}

const isInside = (folder: string, path: string) => {
  const rel = relative(folder, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/**
 * The data folder of a preset, when it is safe to delete it: absolute, below the home folder or below
 * the daemon's own state folder (mise keeps preset data in `<mise state>/daemons/<project>/data/<name>`),
 * and neither the project, nor the home folder, nor mise's config, state or data folder, nor a folder
 * holding any of them.
 */
export async function resettableDataDir(daemon: MiseDaemon, cwd: string): Promise<string | undefined> {
  if (!daemon.data_dir || !isAbsolute(daemon.data_dir)) return undefined;
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const dataDir = await real(daemon.data_dir);
  if (dirname(dataDir) === dataDir) return undefined;
  const home = await real(homedir());
  const stateDir = daemon.state_dir ? await real(daemon.state_dir) : undefined;
  if (!isInside(home, dataDir) && !(stateDir && isInside(stateDir, dataDir))) return undefined;
  const keep = await Promise.all(
    [
      homedir(),
      cwd,
      daemon.root,
      daemon.state_dir,
      globalConfigDir(),
      miseFolder("MISE_STATE_DIR", "XDG_STATE_HOME", [".local", "state"]),
      miseFolder("MISE_DATA_DIR", "XDG_DATA_HOME", [".local", "share"]),
    ]
      .filter((path): path is string => Boolean(path))
      .map(real),
  );
  // a kept folder is the data folder itself or inside it
  const unsafe = keep.some((kept) => kept === dataDir || isInside(dataDir, kept));
  return unsafe ? undefined : dataDir;
}

/**
 * Reset a preset's data the way the mise docs describe: stop it, remove its data folder, start it again
 * (which initializes fresh data). A daemon that was not running stays stopped: `mise daemons stop` fails
 * without a supervisor, and nobody asked to start it.
 */
export async function resetDaemonData(daemon: MiseDaemon, cwd: string): Promise<void> {
  const dataDir = await resettableDataDir(daemon, cwd);
  if (!dataDir) throw new Error(`${daemon.name} has no data folder that is safe to reset.`);
  // the list's status can be old (the daemon may have started since), so ask mise again right before deleting
  const isRunningNow = async () => {
    const current = (await listDaemons(cwd)).find((d) => d.id === daemon.id);
    if (!current) throw new Error(`mise no longer lists ${daemon.name}, so its data was left alone.`);
    return isRunningStatus(current.status);
  };
  const wasRunning = await isRunningNow();
  if (wasRunning) {
    await daemonAction("stop", cwd, { id: daemon.id });
    if (await isRunningNow()) throw new Error(`${daemon.name} is still running, so its data was left alone.`);
  }
  await rm(dataDir, { recursive: true, force: true });
  if (wasRunning) await daemonAction("start", cwd, { id: daemon.id });
}

/** The folder to show for a daemon: the preset's data, else pitchfork's state folder, if it exists. */
export function daemonFolders(daemon: MiseDaemon): { data?: string; state?: string } {
  const exists = (path?: string | null) => (path && existsSync(path) ? path : undefined);
  return { data: exists(daemon.data_dir), state: exists(daemon.state_dir) };
}
