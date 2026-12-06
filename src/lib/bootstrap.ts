import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { expandHome, listConfigFiles, runMiseJson } from "./mise";

/** Where an entry is declared: the TOML table and the key inside it, e.g. `[bootstrap.packages]` and `"brew:jq"`. */
export interface BootstrapDefinition {
  tablePath: string[];
  key: string;
}

export interface BootstrapEntry {
  id: string;
  label: string;
  /** current state in a few words, e.g. the installed version */
  detail?: string;
  /** one line per fact, shown in the entry's detail */
  facts: string[];
  /** the state mise reports, e.g. `installed`, `missing`, `differs`, `create` */
  state: string;
  definition: BootstrapDefinition;
  /** the config file mise says declares it, when it says */
  config?: string;
}

export interface BootstrapSection {
  label: string;
  entries: BootstrapEntry[];
}

/** States that mean "already as the config wants it". */
const OK_STATES = new Set([
  "installed",
  "applied",
  "set",
  "ok",
  "cloned",
  "loaded",
  "active",
  "linked",
  "enabled",
  "running",
  "up-to-date",
  "up_to_date",
  "unchanged",
  "available",
  // a package declared `state = "absent"` that is not installed
  "absent",
]);

/** States that need no action, and none is possible (wrong OS, nothing to inspect). */
const NEUTRAL_STATES = new Set(["skipped", "unavailable", "unsupported", "unknown"]);

export type BootstrapStateKind = "ok" | "neutral" | "pending";

export function stateKind(state: string): BootstrapStateKind {
  if (OK_STATES.has(state)) return "ok";
  if (NEUTRAL_STATES.has(state)) return "neutral";
  return "pending";
}

// ---- the shapes of `mise bootstrap status --json` this view reads; every section may be missing ----

interface Resource {
  id: { kind: string; name: string };
  current: string;
  desired: string;
  action: string;
  origin?: { config?: string } | null;
}

interface BootstrapStatus {
  secrets?: { name: string; env: string; state: string; description?: string }[];
  accounts?: Resource[];
  packages?: Record<
    string,
    {
      available?: boolean;
      packages: {
        package: string;
        requested_version: string;
        desired_state?: string;
        installed_version?: string | null;
        state: string;
      }[];
    }
  >;
  files?: Resource[];
  services?: Resource[];
  firewall?: Resource[];
  compose?: Resource[];
  repos?: {
    path_raw: string;
    path: string;
    url: string;
    ref?: string | null;
    current_ref?: string | null;
    state: string;
    reason?: string;
  }[];
  dotfiles?: {
    files?: { target: string; source: string; mode: string; state: string }[];
    edits?: { target: string; source: string; mode: string; state: string }[];
  };
  mise_shell_activate?: { target: string; shell: string; path: string; mode: string; state: string }[];
  macos_defaults?: {
    available?: boolean;
    entries?: { domain: string; key: string; value: unknown; current: string | null; state: string }[];
  };
  launchd?: { available?: boolean; agents?: { name: string; label: string; path: string; state: string }[] };
  systemd?: { available?: boolean; units?: { name: string; unit: string; state: string }[] };
  login_shell?: { available: boolean; shell: string; current: string | null; user: string; state: string } | null;
  tools?: { tool: string; requested_version: string; resolved_version: string; state: string }[];
  user_services?: {
    name: string;
    scope?: string;
    current: string;
    desired: string;
    action: string;
    path?: string;
    command?: string;
  }[];
  launchd_daemons?: {
    available?: boolean;
    daemons?: { name: string; label: string; path: string; loaded?: boolean; state: string }[];
  };
  macos_power?: {
    available?: boolean;
    entries?: { name: string; value: unknown; current: string | null; state: string }[];
  };
  macos_expect?: {
    available?: boolean;
    entries?: { name: string; expected: string; current: string | null; state: string }[];
  };
  [section: string]: unknown;
}

/** Keys of the report that are read above, or that are not sections of entries. */
const HANDLED_KEYS = new Set([
  "secrets",
  "accounts",
  "packages",
  "files",
  "services",
  "user_services",
  "firewall",
  "compose",
  "repos",
  "dotfiles",
  "mise_shell_activate",
  "macos_defaults",
  "launchd",
  "launchd_daemons",
  "systemd",
  "login_shell",
  "tools",
  "macos_power",
  "macos_expect",
  "last_applied",
]);

/** Sections without a known shape: where their entries are declared, so "Open Entry Definition" can look there. */
const GENERIC_TABLES: Record<string, { label: string; table: string[] }> = {
  macos_login_items: { label: "macOS Login Items", table: ["bootstrap", "settings", "macos", "login_items"] },
  macos_spotlight: { label: "macOS Spotlight", table: ["bootstrap", "settings", "macos", "spotlight"] },
  plugin_deps: { label: "Package Plugins", table: ["bootstrap", "plugins"] },
};

const humanize = (key: string) => key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describe = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * Entries of a section whose shape this extension does not know: the rows of the list (or of the first list
 * inside the section's object), each shown with its name, its state and its other plain fields.
 */
function genericEntries(key: string, value: unknown, table: string[]): BootstrapEntry[] {
  const rows: unknown[] = Array.isArray(value)
    ? value
    : isRecord(value)
      ? (Object.values(value).find(Array.isArray) ?? (value.state !== undefined ? [value] : []))
      : [];
  return rows.filter(isRecord).map((row, i) => {
    const id = isRecord(row.id) ? row.id : undefined;
    const name = String(row.name ?? row.label ?? id?.name ?? row.path ?? row.target ?? row.key ?? `${key} ${i + 1}`);
    const rawState = row.state ?? row.action;
    const state = rawState === "noop" ? "unchanged" : typeof rawState === "string" ? rawState : "unknown";
    const facts = Object.entries(row)
      .filter(([, v]) => v !== null && v !== "" && typeof v !== "object" && describe(v).length <= 200)
      .map(([k, v]) => `${humanize(k)}: ${describe(v)}`);
    return { id: `${key}:${name}`, label: name, facts, state, definition: { tablePath: table, key: name } };
  });
}

/** The table each declarative resource kind is declared in. */
const RESOURCE_TABLES: Record<string, string[]> = {
  user: ["bootstrap", "users"],
  group: ["bootstrap", "groups"],
  package: ["bootstrap", "packages"],
  file: ["bootstrap", "files"],
  directory: ["bootstrap", "directories"],
  service: ["bootstrap", "services"],
  firewall: ["bootstrap", "linux"],
  "firewall-rule": ["bootstrap", "linux", "firewall"],
  compose: ["bootstrap", "compose"],
};

function resourceEntries(resources: Resource[] | undefined): BootstrapEntry[] {
  return (resources ?? []).map((r) => {
    const state = r.action === "noop" ? "unchanged" : r.action;
    return {
      id: `${r.id.kind}:${r.id.name}`,
      label: r.id.name,
      detail: r.current,
      facts: [`Kind: ${r.id.kind}`, `Current: ${r.current}`, `Desired: ${r.desired}`],
      state,
      definition: {
        tablePath: RESOURCE_TABLES[r.id.kind] ?? ["bootstrap"],
        key: r.id.kind === "firewall" ? "firewall" : r.id.name,
      },
      config: r.origin?.config,
    };
  });
}

/** Turns mise's status report into sections of entries, in the order `mise bootstrap` applies them. */
export function bootstrapSections(status: BootstrapStatus): BootstrapSection[] {
  const sections: BootstrapSection[] = [];
  const add = (label: string, entries: BootstrapEntry[]) => {
    if (entries.length > 0) sections.push({ label, entries });
  };

  add(
    "Secrets",
    (status.secrets ?? []).map((s) => ({
      id: `secret:${s.name}`,
      label: s.name,
      detail: s.env,
      facts: [`Environment variable: ${s.env}`, ...(s.description ? [s.description] : [])],
      state: s.state,
      definition: { tablePath: ["bootstrap", "secrets"], key: s.name },
    })),
  );
  add("Accounts", resourceEntries(status.accounts));
  add(
    "Packages",
    Object.entries(status.packages ?? {}).flatMap(([manager, info]) =>
      info.packages.map((p) => ({
        id: `package:${manager}:${p.package}`,
        label: `${manager}:${p.package}`,
        detail: p.installed_version || p.requested_version,
        facts: [
          `Requested: ${p.requested_version}`,
          ...(p.desired_state ? [`Desired: ${p.desired_state}`] : []),
          `Installed: ${p.installed_version || "-"}`,
        ],
        state: info.available === false ? "unavailable" : p.state,
        definition: { tablePath: ["bootstrap", "packages"], key: `${manager}:${p.package}` },
      })),
    ),
  );
  add("Files", resourceEntries(status.files));
  add("Services", resourceEntries(status.services));
  add("Firewall", resourceEntries(status.firewall));
  add("Compose", resourceEntries(status.compose));
  add(
    "Repos",
    (status.repos ?? []).map((r) => ({
      id: `repo:${r.path_raw}`,
      label: r.path_raw,
      detail: r.ref ?? r.current_ref ?? undefined,
      facts: [
        `URL: ${r.url}`,
        `Path: ${r.path}`,
        `Ref: ${r.ref ?? "-"}`,
        `Current ref: ${r.current_ref ?? "-"}`,
        ...(r.reason ? [`Reason: ${r.reason}`] : []),
      ],
      state: r.state,
      definition: { tablePath: ["bootstrap", "repos"], key: r.path_raw },
    })),
  );
  add(
    "Dotfiles",
    [...(status.dotfiles?.files ?? []), ...(status.dotfiles?.edits ?? [])].map((d) => ({
      id: `dotfile:${d.target}`,
      label: d.target,
      detail: d.mode,
      facts: [`Source: ${d.source}`, `Mode: ${d.mode}`],
      state: d.state,
      definition: { tablePath: ["dotfiles"], key: d.target },
    })),
  );
  add(
    "Shell Activation",
    (status.mise_shell_activate ?? []).map((a) => ({
      id: `shell:${a.target}`,
      label: a.path,
      detail: a.mode,
      facts: [`Shell: ${a.shell}`, `Mode: ${a.mode}`],
      state: a.state,
      definition: { tablePath: ["bootstrap", "mise_shell_activate"], key: a.target },
    })),
  );
  add(
    "macOS Defaults",
    (status.macos_defaults?.entries ?? []).map((e) => ({
      id: `default:${e.domain}:${e.key}`,
      label: `${e.domain} ${e.key}`,
      detail: e.current ?? undefined,
      facts: [`Wanted: ${JSON.stringify(e.value)}`, `Current: ${e.current ?? "-"}`],
      state: status.macos_defaults?.available === false ? "unavailable" : e.state,
      definition: { tablePath: ["bootstrap", "settings", "macos", "defaults", e.domain], key: e.key },
    })),
  );
  add(
    "Launchd Agents",
    (status.launchd?.agents ?? []).map((a) => ({
      id: `agent:${a.name}`,
      label: a.name,
      detail: a.label,
      facts: [`Label: ${a.label}`, `Plist: ${a.path}`],
      state: status.launchd?.available === false ? "unavailable" : a.state,
      definition: { tablePath: ["bootstrap", "macos", "launchd", "agents"], key: a.name },
    })),
  );
  add(
    "Systemd Units",
    (status.systemd?.units ?? []).map((u) => ({
      id: `unit:${u.name}`,
      label: u.name,
      detail: u.unit,
      facts: [`Unit: ${u.unit}`],
      state: status.systemd?.available === false ? "unavailable" : u.state,
      definition: { tablePath: ["bootstrap", "linux", "systemd", "units"], key: u.name },
    })),
  );
  if (status.login_shell) {
    const l = status.login_shell;
    add("Login Shell", [
      {
        id: "login-shell",
        label: l.shell,
        detail: l.current ?? undefined,
        facts: [`User: ${l.user}`, `Current: ${l.current ?? "-"}`],
        state: l.available ? l.state : "unavailable",
        definition: { tablePath: ["bootstrap", "user"], key: "login_shell" },
      },
    ]);
  }
  add(
    "User Services",
    (status.user_services ?? []).map((u) => ({
      id: `user-service:${u.name}`,
      label: u.name,
      detail: u.current,
      facts: [
        `Current: ${u.current}`,
        `Desired: ${u.desired}`,
        ...(u.command ? [`Command: ${u.command}`] : []),
        ...(u.path ? [`Path: ${u.path}`] : []),
      ],
      state: u.action === "noop" ? "unchanged" : u.action,
      definition: { tablePath: ["bootstrap", "services"], key: u.name },
    })),
  );
  add(
    "Launchd Daemons",
    (status.launchd_daemons?.daemons ?? []).map((d) => ({
      id: `launchd-daemon:${d.name}`,
      label: d.name,
      detail: d.label,
      facts: [`Label: ${d.label}`, `Plist: ${d.path}`, `Loaded: ${d.loaded ? "yes" : "no"}`],
      state: status.launchd_daemons?.available === false ? "unavailable" : d.state,
      definition: { tablePath: ["bootstrap", "macos", "launchd", "daemons"], key: d.name },
    })),
  );
  add(
    "macOS Power",
    (status.macos_power?.entries ?? []).map((e) => ({
      id: `power:${e.name}`,
      label: e.name,
      detail: e.current ?? undefined,
      facts: [`Wanted: ${JSON.stringify(e.value)}`, `Current: ${e.current ?? "-"}`],
      state: status.macos_power?.available === false ? "unavailable" : e.state,
      definition: { tablePath: ["bootstrap", "settings", "macos", "power"], key: e.name },
    })),
  );
  add(
    "macOS Expectations",
    (status.macos_expect?.entries ?? []).map((e) => ({
      id: `expect:${e.name}`,
      label: e.name,
      detail: e.current ?? undefined,
      facts: [`Expected: ${e.expected}`, `Current: ${e.current ?? "-"}`],
      state: status.macos_expect?.available === false ? "unavailable" : e.state,
      definition: { tablePath: ["bootstrap", "settings", "macos", "expect"], key: e.name },
    })),
  );
  add(
    "Tools",
    (status.tools ?? []).map((t) => ({
      id: `tool:${t.tool}`,
      label: t.tool,
      detail: t.resolved_version || t.requested_version,
      facts: [`Requested: ${t.requested_version}`, `Resolved: ${t.resolved_version || "-"}`],
      state: t.state,
      definition: { tablePath: ["tools"], key: t.tool },
    })),
  );
  // a section mise adds later, or whose shape is not known here, is listed rather than dropped
  for (const [key, value] of Object.entries(status)) {
    if (HANDLED_KEYS.has(key)) continue;
    const known = GENERIC_TABLES[key];
    add(known?.label ?? humanize(key), genericEntries(key, value, known?.table ?? ["bootstrap"]));
  }
  return sections;
}

export async function getBootstrapStatus(cwd: string): Promise<BootstrapSection[]> {
  return bootstrapSections(await runMiseJson<BootstrapStatus>(["bootstrap", "status"], { cwd }));
}

// ---------- locating an entry in a config file ----------

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The ways an entry's key can be written: as reported, and with the home folder collapsed to `~`. */
function keyVariants(key: string): string[] {
  const home = homedir();
  const collapsed = key === home || key.startsWith(`${home}/`) ? `~${key.slice(home.length)}` : undefined;
  return collapsed ? [key, collapsed] : [key];
}

const keyAlternatives = (keys: string[]) =>
  keys.map((k) => `"${escapeRegExp(k)}"|'${escapeRegExp(k)}'|${escapeRegExp(k)}`).join("|");

/**
 * A TOML key path split into its segments, with quotes removed: `a."b.c".d` is `["a", "b.c", "d"]`.
 * Undefined when the text is not a plain key path.
 */
export function parseKeyPath(text: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  const skipSpace = () => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  for (;;) {
    skipSpace();
    const quote = text[i];
    if (quote === '"' || quote === "'") {
      let segment = "";
      let j = i + 1;
      for (; j < text.length && text[j] !== quote; j++) {
        // a basic string can escape characters; a literal string ('…') cannot
        if (quote === '"' && text[j] === "\\" && j + 1 < text.length) j++;
        segment += text[j];
      }
      if (j >= text.length) return undefined;
      out.push(segment);
      i = j + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(i))?.[0];
      if (!bare) return undefined;
      out.push(bare);
      i += bare.length;
    }
    skipSpace();
    if (i >= text.length) return out;
    if (text[i] !== ".") return undefined;
    i++;
  }
}

/** The part of `line` before the first `=` outside quotes, or undefined without one. */
function keyBeforeEquals(line: string): string | undefined {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "=") return line.slice(0, i);
    else if (c === "#") return undefined;
  }
  return undefined;
}

/** The table a header line opens (`[a."b"]` or `[[a.b]]`), or undefined for any other line. */
function headerPath(line: string): string[] | undefined {
  const match = /^\s*\[\[?(.*?)\]\]?\s*(?:#.*)?$/.exec(line);
  return match ? parseKeyPath(match[1]) : undefined;
}

const startsWith = (path: string[], prefix: string[]) =>
  path.length >= prefix.length && prefix.every((segment, i) => path[i] === segment);

/**
 * The 1-based line where `definition` is written in `text`: as a key inside its `[table]`, as a dotted key
 * (`bootstrap.packages."brew:jq" = ...`) or as a table of its own (`[bootstrap.files."/x"]`). Table and key
 * segments are compared after removing their quotes, so `[….defaults."com.apple.dock"]` matches the domain.
 */
export function findDefinitionLine(text: string, { tablePath, key }: BootstrapDefinition): number | undefined {
  const targets = keyVariants(key).map((k) => [...tablePath, k]);
  const matches = (path: string[]) => targets.some((target) => startsWith(path, target));
  let table: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = headerPath(lines[i]);
    if (header) {
      if (matches(header)) return i + 1;
      table = header;
      continue;
    }
    const before = keyBeforeEquals(lines[i]);
    const keyPath = before === undefined ? undefined : parseKeyPath(before);
    if (keyPath && matches([...table, ...keyPath])) return i + 1;
  }
  return undefined;
}

/** A weaker match for when the exact table has no such key: the key in key position or quoted, outside comments. */
export function findLooseDefinitionLine(text: string, { key }: BootstrapDefinition): number | undefined {
  const keys = keyVariants(key);
  const keyPattern = new RegExp(`^\\s*(?:${keyAlternatives(keys)})\\s*(?:=|\\.)`);
  const anywhere = text
    .split("\n")
    .findIndex((l) => !/^\s*#/.test(l) && (keyPattern.test(l) || keys.some((k) => l.includes(`"${k}"`))));
  return anywhere >= 0 ? anywhere + 1 : undefined;
}

export interface DefinitionLocation {
  file: string;
  /** 1-based; undefined when the file is known but the key was not found in it */
  line?: number;
}

/** Finds the config file (and line) declaring an entry, trying the file mise names first. */
export async function locateDefinition(entry: BootstrapEntry, cwd: string): Promise<DefinitionLocation | undefined> {
  const files = [
    ...(entry.config ? [entry.config] : []),
    ...(await listConfigFiles(cwd)).map((f) => expandHome(f.path)).filter((p) => p.endsWith(".toml")),
  ];
  const fallback: DefinitionLocation | undefined = entry.config ? { file: entry.config } : undefined;
  const texts = new Map<string, string>();
  for (const file of new Set(files)) {
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text !== undefined) texts.set(file, text);
  }
  // the exact table in any file beats a loose match in an earlier one
  for (const find of [findDefinitionLine, findLooseDefinitionLine]) {
    for (const [file, text] of texts) {
      const line = find(text, entry.definition);
      if (line !== undefined) return { file, line };
    }
  }
  return fallback;
}
