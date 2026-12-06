import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  Detail,
  Form,
  Icon,
  Keyboard,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { showFailureToast, useCachedPromise, useCachedState, usePromise } from "@raycast/utils";
import { sep } from "node:path";
import { Fragment, useState } from "react";
import { ProjectDropdown } from "./components/ProjectDropdown";
import { AffectedTasksView } from "./components/AffectedTasksView";
import { StreamedRun } from "./components/StreamedRun";
import { TaskValidationView } from "./components/TaskValidationView";
import { CreateTaskForm } from "./create-task";
import { StateEmptyView } from "./lib/empty-view";
import {
  EXPERIMENTAL_ENV,
  getProjectGraph,
  getTaskDeps,
  getTaskInfo,
  listTasks,
  runMise,
  type MiseTask,
  type UsageArg,
  type UsageCmd,
  type UsageFlag,
} from "./lib/mise";
import { projectLabel, tildify } from "./lib/projects";
import {
  localTaskNames,
  normalizeGroupMode,
  splitMonorepoTask,
  taskProjectLabel,
  type TaskGroupMode,
} from "./lib/tasks";
import { useProject } from "./lib/use-project";

interface ProjectProps {
  project: string;
  cwd?: string;
}

function sourceLabel(source: string, cwd?: string): string {
  if (cwd && source.startsWith(cwd + sep)) return source.slice(cwd.length + 1);
  return tildify(source);
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * Splits the value of a list-valued arg or flag on whitespace, like a shell: quotes keep spaces in a value
 * (`a 'b c'` is two values). Backslashes stay as they are, so Windows paths keep working.
 */
export function words(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = undefined;
      else current += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += c;
      started = true;
    }
  }
  if (started) out.push(current);
  return out;
}

// ---------- Form generated from a task's usage spec ----------

/** One command on the way to the one that runs: its fields, and the word that selects it. */
export interface UsageLevel {
  /** unique per command and used in field ids: "" for the task itself, "staging", "staging eu" */
  key: string;
  /** the subcommand word; undefined for the task itself */
  word?: string;
  args: UsageArg[];
  flags: UsageFlag[];
}

/** A command the form can run, with the commands that lead to it. */
export interface UsagePath {
  key: string;
  title: string;
  levels: UsageLevel[];
}

function usageLevel(cmd: UsageCmd, key: string, word?: string): UsageLevel {
  return {
    key,
    word,
    args: (cmd.args ?? []).filter((a) => !a.hide),
    flags: (cmd.flags ?? []).filter((f) => !f.hide),
  };
}

/**
 * The task and each of its subcommands (`cmd "staging" { … }`), depth first. A command that sets
 * `subcommand_required` cannot run on its own, so only its subcommands are offered.
 */
export function usagePaths(root: UsageCmd, task: string): UsagePath[] {
  const out: UsagePath[] = [];
  const walk = (cmd: UsageCmd, levels: UsageLevel[], path: string[]) => {
    const subs = Object.entries(cmd.subcommands ?? {}).filter(([, sub]) => !sub.hide);
    if (!(cmd.subcommand_required && subs.length > 0))
      out.push({ key: path.join(" "), title: [task, ...path].join(" "), levels });
    for (const [name, sub] of subs) {
      const next = [...path, name];
      walk(sub, [...levels, usageLevel(sub, next.join(" "), name)], next);
    }
  };
  walk(root, [usageLevel(root, "")], []);
  return out;
}

/** Whether the task needs the form: a command to pick (even a single required subcommand) or fields to fill. */
const hasFields = (paths: UsagePath[]) =>
  paths.length > 1 || paths.some((p) => p.key !== "" || p.levels.some((l) => l.args.length > 0 || l.flags.length > 0));

type FormValue = string | boolean | string[];
type FormValues = Record<string, FormValue>;

const fieldId = (kind: "arg" | "flag", level: UsageLevel, name: string) => `${kind}:${level.key}:${name}`;

/** The values of a field: a picked list, or its text split into words when the field takes several. */
function fieldItems(value: FormValue | undefined, variadic?: boolean): string[] {
  if (Array.isArray(value)) return value;
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return [];
  return variadic ? words(text) : [text];
}

function flagToken(flag: UsageFlag): string {
  return flag.long.length > 0 ? `--${flag.long[0]}` : `-${flag.short[0]}`;
}

function flagTitle(flag: UsageFlag): string {
  return [...flag.short.map((s) => `-${s}`), ...flag.long.map((l) => `--${l}`)].join(", ");
}

/** The most times a count flag is passed, so a typo such as 1000000 cannot build a huge command line. */
const MAX_COUNT = 100;

function levelArgs(level: UsageLevel, values: FormValues, isLast: boolean) {
  const flags: string[] = [];
  for (const flag of level.flags) {
    const value = values[fieldId("flag", level, flag.name)];
    if (flag.count) {
      // long form, repeated: mise reads a leading short cluster such as -vvv as a positional value
      const times = Math.min(parseInt(String(value ?? ""), 10) || 0, MAX_COUNT);
      for (let i = 0; i < times; i++) flags.push(flagToken(flag));
      continue;
    }
    if (!flag.arg) {
      const defaultOn = asArray(flag.default).join(" ") === "true";
      if (value === true && !defaultOn) flags.push(flagToken(flag));
      // a default-true flag is only turned off by its negation
      if (value === false && defaultOn && flag.negate) flags.push(flag.negate);
      continue;
    }
    // attached (`--flag=value`), so a value that starts with `-` is not read as another flag
    for (const item of fieldItems(value, flag.var)) flags.push(`${flagToken(flag)}=${item}`);
  }

  // undefined marks a blank single value, which keeps the place of the arguments after it
  const positional: (string | undefined)[] = [];
  for (const arg of level.args) {
    const items = fieldItems(values[fieldId("arg", level, arg.name)], arg.var);
    if (items.length > 0) positional.push(...items);
    else if (!arg.var) positional.push(undefined);
  }
  while (positional.length > 0 && positional[positional.length - 1] === undefined) positional.pop();
  // a blank before a given value has to be passed to keep the places; `validate` rejects one backed by a variable
  const resolved = positional.map((p) => p ?? "");

  const needsSeparator = isLast && resolved.some((p) => p.startsWith("-"));
  return [...flags, ...(needsSeparator ? ["--"] : []), ...resolved];
}

/** The arguments after the task name: each command's flags and arguments, and the word of each subcommand. */
export function buildTaskArgs(levels: UsageLevel[], values: FormValues): string[] {
  return levels.flatMap((level, i) => [
    ...(level.word ? [level.word] : []),
    ...levelArgs(level, values, i === levels.length - 1),
  ]);
}

function countError(count: number, min?: number, max?: number): string | undefined {
  if (min !== undefined && count < min) return `Enter at least ${min} values`;
  if (max !== undefined && count > max) return `Enter at most ${max} values`;
  return undefined;
}

/** Field errors for the selected command, keyed by field id. */
function validate(levels: UsageLevel[], values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const level of levels) {
    // a blank argument before a filled one is passed as "", which would hide the variable backing it;
    // passing the variable's value instead would put it (maybe a secret) on the command line, so ask for it
    const filled = level.args.map((arg) => fieldItems(values[fieldId("arg", level, arg.name)], arg.var).length > 0);
    const lastFilled = filled.lastIndexOf(true);
    level.args.forEach((arg, i) => {
      if (arg.env && !arg.var && !filled[i] && i < lastFilled)
        errors[fieldId("arg", level, arg.name)] = `Fill this in, or clear the arguments after it to use $${arg.env}`;
    });
    // a value backed by an environment variable may be left empty: mise reads the variable, or says it is missing
    for (const arg of level.args) {
      if (errors[fieldId("arg", level, arg.name)]) continue;
      const id = fieldId("arg", level, arg.name);
      const items = fieldItems(values[id], arg.var);
      if (arg.required && !arg.env && items.length === 0) errors[id] = "Required";
      else if (arg.var && items.length > 0) {
        const error = countError(items.length, arg.var_min, arg.var_max);
        if (error) errors[id] = error;
      }
    }
    for (const flag of level.flags) {
      const id = fieldId("flag", level, flag.name);
      const value = values[id];
      if (flag.count) {
        const text = typeof value === "string" ? value.trim() : "";
        if (text && (!/^\d+$/.test(text) || parseInt(text, 10) > MAX_COUNT))
          errors[id] = `Enter a whole number from 0 to ${MAX_COUNT}`;
        // a required count flag has to be passed at least once
        else if (flag.required && !flag.env && !(parseInt(text, 10) > 0))
          errors[id] = `Required: enter a number from 1 to ${MAX_COUNT}`;
        continue;
      }
      if (!flag.arg) {
        // a required flag without a value has to be passed, unless it is on by default
        const defaultOn = asArray(flag.default).join(" ") === "true";
        if (flag.required && !flag.env && !defaultOn && value !== true) errors[id] = "Required";
        continue;
      }
      const items = fieldItems(value, flag.var);
      if (flag.required && !flag.env && items.length === 0) errors[id] = "Required";
      else if (flag.var && items.length > 0) {
        const error = countError(items.length, flag.var_min, flag.var_max);
        if (error) errors[id] = error;
      }
    }
  }
  return errors;
}

function withEnvHint(help: string | undefined, env: string | undefined, fallback: string[] = []): string | undefined {
  if (!env) return help;
  const hint =
    fallback.length > 0
      ? `Leave empty to use $${env}, or ${fallback.join(" ")} when it is not set.`
      : `Leave empty to use $${env}.`;
  return help ? `${help}\n${hint}` : hint;
}

/**
 * A field's prefilled value. A field backed by a variable starts empty: a prefilled default would be passed
 * explicitly and win over the variable, while mise itself falls back to the default when the variable is unset.
 */
const prefill = (env: string | undefined, def: string[]) => (env ? [] : def);

function UsageField({ id, title, arg, defaultValue, info, error, onChange }: UsageFieldProps) {
  const choices = arg.choices?.choices;
  if (choices && choices.length > 0 && arg.var) {
    return (
      <Form.TagPicker
        id={id}
        title={title}
        defaultValue={defaultValue.filter((d) => choices.includes(d))}
        info={info}
        error={error}
        onChange={onChange}
      >
        {choices.map((c) => (
          <Form.TagPicker.Item key={c} title={c} value={c} />
        ))}
      </Form.TagPicker>
    );
  }
  if (choices && choices.length > 0) {
    return (
      <Form.Dropdown
        id={id}
        title={title}
        defaultValue={defaultValue[0] || (arg.required && !arg.env ? choices[0] : "")}
        info={info}
        error={error}
        onChange={onChange}
      >
        {arg.required && !arg.env ? null : <Form.Dropdown.Item title={arg.env ? `$${arg.env}` : "None"} value="" />}
        {choices.map((c) => (
          <Form.Dropdown.Item key={c} title={c} value={c} />
        ))}
      </Form.Dropdown>
    );
  }
  return (
    <Form.TextField
      id={id}
      title={title}
      placeholder={arg.required && !arg.env ? "Required" : "Optional"}
      defaultValue={defaultValue.join(" ")}
      info={info}
      error={error}
      onChange={onChange}
    />
  );
}

interface UsageFieldProps {
  id: string;
  title: string;
  arg: UsageArg;
  defaultValue: string[];
  info?: string;
  error?: string;
  onChange: () => void;
}

/** How a task is started: `mise run` with options, or `mise watch`. */
interface RunMode {
  /** everything before the task name, e.g. ["run", "--force"] or ["watch"] */
  prefix: string[];
  env?: Record<string, string>;
}

const PLAIN_RUN: RunMode = { prefix: ["run"] };

function runTarget(task: string, mode: RunMode, extra: string[], cwd: string | undefined, project: string) {
  // `mise watch` reads flags after the task name as its own options; task arguments go after `--`
  const isWatch = mode.prefix[0] === "watch";
  const args = [...mode.prefix, task, ...(isWatch && extra.length > 0 ? ["--"] : []), ...extra];
  return <StreamedRun title={`mise ${args.join(" ")}`} args={args} cwd={cwd} env={mode.env} project={project} />;
}

function LevelFields({
  level,
  errors,
  clear,
}: {
  level: UsageLevel;
  errors: Record<string, string>;
  clear: (id: string) => () => void;
}) {
  return (
    <>
      {level.flags.map((flag) => {
        const id = fieldId("flag", level, flag.name);
        const def = asArray(flag.default);
        if (flag.count) {
          return (
            <Form.TextField
              key={id}
              id={id}
              title={flagTitle(flag)}
              placeholder="0"
              info={[flag.help, "How many times to pass the flag, e.g. 3 for -vvv."].filter(Boolean).join("\n")}
              error={errors[id] || undefined}
              onChange={clear(id)}
            />
          );
        }
        if (!flag.arg && def.join(" ") === "true" && !flag.negate) {
          // on by default and the spec gives no way to turn it off
          return <Form.Description key={id} title={flagTitle(flag)} text={`${flag.help ?? flag.name} (always on)`} />;
        }
        if (!flag.arg) {
          return (
            <Form.Checkbox
              key={id}
              id={id}
              title={flagTitle(flag)}
              label={flag.help ?? flag.name}
              defaultValue={def.join(" ") === "true"}
              error={errors[id] || undefined}
              onChange={clear(id)}
            />
          );
        }
        return (
          <UsageField
            key={id}
            id={id}
            title={flag.var ? `${flagTitle(flag)} (Multiple)` : flagTitle(flag)}
            arg={{ ...flag.arg, required: flag.required, env: flag.env, var: flag.var }}
            defaultValue={prefill(flag.env, def)}
            info={withEnvHint(flag.help, flag.env, def)}
            error={errors[id] || undefined}
            onChange={clear(id)}
          />
        );
      })}
      {level.args.map((arg) => {
        const id = fieldId("arg", level, arg.name);
        return (
          <UsageField
            key={id}
            id={id}
            title={arg.var ? `${arg.name} (Multiple)` : arg.name}
            arg={arg}
            defaultValue={prefill(arg.env, asArray(arg.default))}
            info={withEnvHint(arg.help, arg.env, asArray(arg.default))}
            error={errors[id] || undefined}
            onChange={clear(id)}
          />
        );
      })}
    </>
  );
}

function TaskArgsForm({
  task,
  paths,
  cwd,
  project,
  mode = PLAIN_RUN,
}: ProjectProps & { task: string; paths: UsagePath[]; mode?: RunMode }) {
  const { push } = useNavigation();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState(paths[0]?.key ?? "");
  const path = paths.find((p) => p.key === selected) ?? paths[0];

  async function submit(values: FormValues) {
    const next = validate(path.levels, values);
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    push(runTarget(task, mode, buildTaskArgs(path.levels, values), cwd, project));
  }

  const clear = (id: string) => () => setErrors((e) => ({ ...e, [id]: "" }));

  return (
    <Form
      navigationTitle={`Run ${task}`}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Run Task" icon={Icon.Play} onSubmit={submit} />
        </ActionPanel>
      }
    >
      {paths.length > 1 || paths[0]?.key ? (
        <Form.Dropdown id="command" title="Command" value={selected} onChange={setSelected}>
          {paths.map((p) => (
            <Form.Dropdown.Item key={p.key} title={p.title} value={p.key} />
          ))}
        </Form.Dropdown>
      ) : null}
      {path.levels.map((level, i) => (
        <Fragment key={level.key}>
          {i > 0 && (level.flags.length > 0 || level.args.length > 0) ? <Form.Separator /> : null}
          <LevelFields level={level} errors={errors} clear={clear} />
        </Fragment>
      ))}
    </Form>
  );
}

// ---------- Detail views ----------

function CommandOutput({
  title,
  args,
  cwd,
  env,
}: {
  title: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}) {
  const { data, error, isLoading, revalidate } = usePromise(
    async () => {
      try {
        return { text: await runMise(args, { cwd, env }), failed: false };
      } catch (e) {
        return { text: e instanceof Error ? e.message : String(e), failed: true };
      }
    },
    [],
    { failureToastOptions: { title: `Could Not Run ${title}` } },
  );
  const body = data ? data.text.trim().replace(/```/g, "ʼʼʼ") : error ? String(error) : "";
  const markdown = isLoading
    ? "_Loading…_"
    : (data?.failed ? `**Failed**\n\n` : "") + (body ? "```\n" + body + "\n```" : "_No output._");
  return (
    <Detail
      navigationTitle={title}
      isLoading={isLoading}
      markdown={markdown}
      actions={
        <ActionPanel>
          <Action
            title="Reload"
            icon={Icon.ArrowClockwise}
            shortcut={Keyboard.Shortcut.Common.Refresh}
            onAction={revalidate}
          />
          {data ? <Action.CopyToClipboard title="Copy Output" content={data.text} /> : null}
        </ActionPanel>
      }
    />
  );
}

function DependenciesView({ task, cwd }: { task?: string; cwd?: string }) {
  const { data, isLoading, error, revalidate } = useCachedPromise(getTaskDeps, [task, cwd], {
    failureToastOptions: { title: "Could Not Load Dependencies" },
  });
  const text = data?.trim() ?? "";
  const markdown = error
    ? `**Failed**\n\n\`\`\`\n${error.message}\n\`\`\``
    : isLoading && !data
      ? "_Loading…_"
      : text
        ? "```\n" + text.replace(/```/g, "ʼʼʼ") + "\n```"
        : "_No dependencies._";
  return (
    <Detail
      navigationTitle={task ? `Dependencies of ${task}` : "All Task Dependencies"}
      isLoading={isLoading}
      markdown={markdown}
      actions={
        <ActionPanel>
          <Action
            title="Reload"
            icon={Icon.ArrowClockwise}
            shortcut={Keyboard.Shortcut.Common.Refresh}
            onAction={revalidate}
          />
          {text ? <Action.CopyToClipboard title="Copy Dependencies" content={text} /> : null}
        </ActionPanel>
      }
    />
  );
}

// ---------- Actions ----------

function RunTaskAction({
  task,
  cwd,
  project,
  title = "Run Task",
  icon = Icon.Play,
  mode = PLAIN_RUN,
}: ProjectProps & { task: string; title?: string; icon?: Icon; mode?: RunMode }) {
  const { push } = useNavigation();

  // every way of running a task asks for its usage arguments first, or mise rejects missing ones
  async function run() {
    const toast = await showToast({ style: Toast.Style.Animated, title: "Reading Task Arguments…" });
    try {
      const info = await getTaskInfo(task, cwd);
      toast.hide();
      const cmd = info.usage_spec?.cmd;
      const paths = cmd ? usagePaths(cmd, task) : [];
      if (hasFields(paths)) {
        push(<TaskArgsForm task={task} paths={paths} cwd={cwd} project={project} mode={mode} />);
      } else {
        push(runTarget(task, mode, [], cwd, project));
      }
    } catch (error) {
      toast.hide();
      await showFailureToast(error, { title: "Could Not Read Task Arguments" });
    }
  }

  return <Action title={title} icon={icon} onAction={run} />;
}

async function clearTaskCache(task: string, cwd?: string) {
  const confirmed = await confirmAlert({
    title: "Clear Task Cache?",
    message: `Deletes the cached artifacts of ${task}. The task runs from scratch next time.`,
    primaryAction: { title: "Clear Cache", style: Alert.ActionStyle.Destructive },
  });
  if (!confirmed) return;
  const toast = await showToast({ style: Toast.Style.Animated, title: "Clearing Task Cache…" });
  try {
    await runMise(["cache", "clear", "--task", task], { cwd, env: EXPERIMENTAL_ENV });
    toast.style = Toast.Style.Success;
    toast.title = "Cleared Task Cache";
    toast.message = task;
  } catch (error) {
    toast.hide();
    await showFailureToast(error, { title: "Could Not Clear Task Cache" });
  }
}

// ---------- List ----------

function taskDetail(task: MiseTask, cwd?: string) {
  const run = task.run.join("\n").trim();
  const list = (title: string, items?: string[]) =>
    items && items.length > 0 ? <List.Item.Detail.Metadata.Label title={title} text={items.join(", ")} /> : null;
  return (
    <List.Item.Detail
      markdown={run ? "```sh\n" + run.replace(/```/g, "ʼʼʼ") + "\n```" : "_No run command._"}
      metadata={
        <List.Item.Detail.Metadata>
          <List.Item.Detail.Metadata.Label title="Name" text={task.name} />
          {task.description ? <List.Item.Detail.Metadata.Label title="Description" text={task.description} /> : null}
          {list("Aliases", task.aliases)}
          {list("Tags", task.tags)}
          {list("Depends", task.depends)}
          {list("Depends Post", task.depends_post)}
          {list("Wait For", task.wait_for)}
          {list("Sources", task.sources)}
          {list("Outputs", task.outputs)}
          {task.dir ? <List.Item.Detail.Metadata.Label title="Directory" text={tildify(task.dir)} /> : null}
          <List.Item.Detail.Metadata.Separator />
          <List.Item.Detail.Metadata.Label title="Source" text={sourceLabel(task.file ?? task.source, cwd)} />
        </List.Item.Detail.Metadata>
      }
    />
  );
}

export default function Command() {
  const { project, setProject, cwd, projects } = useProject();
  const [showHidden, setShowHidden] = useCachedState("mise.tasks.showHidden", false);
  // older versions cached a boolean here: true grouped by source file, false was a flat list
  const [storedMode, setStoredMode] = useCachedState<string | boolean>("mise.tasks.grouped", "source");
  const [showDetail, setShowDetail] = useCachedState("mise.tasks.showDetail", false);

  const {
    data: loaded,
    isLoading,
    error,
    revalidate,
  } = useCachedPromise(
    async (dir: string | undefined, hidden: boolean) => {
      //  only works under a monorepo root; there, list the tasks of every project
      let monorepo = false;
      if (dir !== undefined) {
        try {
          await getProjectGraph(dir);
          monorepo = true;
        } catch {
          // not a monorepo (or mise cannot run here, which listing the tasks reports)
        }
      }
      return { dir, monorepo, tasks: await listTasks(dir, hidden, monorepo) };
    },
    [cwd, showHidden],
    { keepPreviousData: true, failureToastOptions: { title: "Could Not Load Tasks" } },
  );
  // keepPreviousData holds the last project's tasks while the new one loads; never run those here
  const tasks = loaded && loaded.dir === cwd ? loaded.tasks : undefined;
  const monorepo = loaded && loaded.dir === cwd ? loaded.monorepo : false;
  // grouping by project only makes sense where tasks have projects
  const stored = normalizeGroupMode(storedMode);
  const mode: TaskGroupMode = stored === "project" && !monorepo ? "source" : stored;

  const sections = new Map<string, MiseTask[]>();
  for (const task of tasks ?? []) {
    const key =
      mode === "project"
        ? taskProjectLabel(task.name)
        : mode === "source"
          ? sourceLabel(task.file ?? task.source, cwd)
          : "";
    sections.set(key, [...(sections.get(key) ?? []), task]);
  }
  // group by the config file; file tasks live in their own script, so group those by directory
  const orderedSections = [...sections.entries()].sort(([a], [b]) => a.localeCompare(b));

  const createAction = (
    <Action.Push
      title="Create Task"
      icon={Icon.Plus}
      shortcut={Keyboard.Shortcut.Common.New}
      target={<CreateTaskForm project={project} onCreated={revalidate} />}
    />
  );

  const listActions = (
    <>
      {createAction}
      <Action.Push title="Show All Dependencies" icon={Icon.Network} target={<DependenciesView cwd={cwd} />} />
      {cwd !== undefined ? (
        <>
          <Action.Push
            title="Run Affected Tasks"
            icon={Icon.CodeBlock}
            target={
              <AffectedTasksView
                project={project}
                cwd={cwd}
                taskNames={localTaskNames((tasks ?? []).map((t) => t.name))}
              />
            }
          />
          <Action.Push
            title="Validate Tasks"
            icon={Icon.CheckList}
            target={<TaskValidationView project={project} cwd={cwd} tasks={tasks ?? []} />}
          />
        </>
      ) : null}
      {monorepo ? (
        <Action.Push
          title="Show Monorepo Project Graph"
          icon={Icon.Network}
          target={<CommandOutput title="Monorepo Project Graph" args={["tasks", "graph"]} cwd={cwd} />}
        />
      ) : null}
      {mode !== "source" ? (
        <Action title="Group by Source File" icon={Icon.Document} onAction={() => setStoredMode("source")} />
      ) : null}
      {monorepo && mode !== "project" ? (
        <Action title="Group by Project" icon={Icon.Folder} onAction={() => setStoredMode("project")} />
      ) : null}
      {mode !== "flat" ? (
        <Action title="Show Flat List" icon={Icon.List} onAction={() => setStoredMode("flat")} />
      ) : null}
      <Action
        title={showHidden ? "Hide Hidden Tasks" : "Show Hidden Tasks"}
        icon={showHidden ? Icon.EyeDisabled : Icon.Eye}
        onAction={() => setShowHidden(!showHidden)}
      />
      <Action
        title={showDetail ? "Hide Details" : "Show Details"}
        icon={Icon.Sidebar}
        shortcut={{ macOS: { modifiers: ["cmd"], key: "d" }, Windows: { modifiers: ["ctrl"], key: "d" } }}
        onAction={() => setShowDetail(!showDetail)}
      />
      <Action
        title="Reload"
        icon={Icon.ArrowClockwise}
        shortcut={Keyboard.Shortcut.Common.Refresh}
        onAction={revalidate}
      />
    </>
  );

  return (
    <List
      isLoading={isLoading}
      isShowingDetail={showDetail && (tasks?.length ?? 0) > 0}
      searchBarPlaceholder="Search Tasks by Name, Alias, Description or Tag"
      searchBarAccessory={<ProjectDropdown project={project} projects={projects} onChange={setProject} />}
    >
      {!isLoading && (tasks?.length ?? 0) === 0 ? (
        <StateEmptyView
          error={error}
          emptyTitle="No Tasks"
          emptyDescription={
            showHidden
              ? `${projectLabel(project)} defines no tasks. Use Create Task to add one.`
              : `${projectLabel(project)} has no visible tasks. Show hidden tasks, or use Create Task to add one.`
          }
          onReload={revalidate}
          extraActions={
            // an empty list has no rows, so their actions have to be offered here
            <>
              {createAction}
              <Action
                title={showHidden ? "Hide Hidden Tasks" : "Show Hidden Tasks"}
                icon={showHidden ? Icon.EyeDisabled : Icon.Eye}
                onAction={() => setShowHidden(!showHidden)}
              />
            </>
          }
        />
      ) : null}
      {orderedSections.map(([source, items]) => (
        <List.Section key={source || "all"} title={source || undefined} subtitle={`${items.length}`}>
          {items.map((task) => {
            const file = task.file ?? task.source;
            const accessories: List.Item.Accessory[] = [];
            for (const alias of task.aliases) accessories.push({ tag: alias, tooltip: "Alias" });
            if (task.depends.length > 0)
              accessories.push({
                icon: Icon.Network,
                text: String(task.depends.length),
                tooltip: `Depends on ${task.depends.join(", ")}`,
              });
            if (task.global) accessories.push({ tag: { value: "Global", color: Color.Blue } });
            if (task.hide) accessories.push({ icon: Icon.EyeDisabled, tooltip: "Hidden" });
            return (
              <List.Item
                key={`${task.source}:${task.name}`}
                title={(mode === "project" && splitMonorepoTask(task.name)?.task) || task.name}
                subtitle={showDetail ? undefined : task.description}
                icon={task.file ? Icon.Terminal : Icon.Document}
                keywords={[
                  task.name,
                  ...task.aliases,
                  ...(task.tags ?? []),
                  task.description,
                  sourceLabel(file, cwd),
                ].filter(Boolean)}
                accessories={accessories}
                detail={showDetail ? taskDetail(task, cwd) : undefined}
                actions={
                  <ActionPanel>
                    <ActionPanel.Section>
                      <RunTaskAction task={task.name} cwd={cwd} project={project} />
                      <RunTaskAction
                        task={task.name}
                        cwd={cwd}
                        project={project}
                        title="Run Task Forced"
                        icon={Icon.Bolt}
                        mode={{ prefix: ["run", "--force"] }}
                      />
                      <RunTaskAction
                        task={task.name}
                        cwd={cwd}
                        project={project}
                        title="Run Without Task Cache"
                        icon={Icon.XMarkCircle}
                        mode={{ prefix: ["run", "--task-cache", "off"], env: EXPERIMENTAL_ENV }}
                      />
                      <RunTaskAction
                        task={task.name}
                        cwd={cwd}
                        project={project}
                        title="Run Without Remote Task Cache"
                        icon={Icon.XMarkCircle}
                        mode={{ prefix: ["run", "--no-cache"] }}
                      />
                      <RunTaskAction
                        task={task.name}
                        cwd={cwd}
                        project={project}
                        title="Run in Watch Mode"
                        icon={Icon.Eye}
                        mode={{ prefix: ["watch"] }}
                      />
                      <RunTaskAction
                        task={task.name}
                        cwd={cwd}
                        project={project}
                        title="Dry Run"
                        icon={Icon.Clipboard}
                        mode={{ prefix: ["run", "--dry-run"] }}
                      />
                    </ActionPanel.Section>
                    <ActionPanel.Section>
                      <Action.Push
                        title="Show Dependencies"
                        icon={Icon.Network}
                        target={<DependenciesView task={task.name} cwd={cwd} />}
                      />
                      <Action.Push
                        title="Explain Task Cache"
                        icon={Icon.QuestionMark}
                        target={
                          <CommandOutput
                            title={`Cache of ${task.name}`}
                            args={["cache", "task", task.name]}
                            cwd={cwd}
                            env={EXPERIMENTAL_ENV}
                          />
                        }
                      />
                      <Action
                        title="Clear Task Cache"
                        icon={Icon.Trash}
                        style={Action.Style.Destructive}
                        onAction={() => clearTaskCache(task.name, cwd)}
                      />
                    </ActionPanel.Section>
                    <ActionPanel.Section>
                      {task.file ? (
                        // a file task is an executable script; opening it directly could run it
                        <Action.OpenWith title="Open Task Definition with" path={file} />
                      ) : (
                        <Action.Open title="Open Task Definition" target={file} />
                      )}
                      <Action.ShowInFinder path={file} />
                      <Action.CopyToClipboard
                        title="Copy Task Name"
                        content={task.name}
                        shortcut={Keyboard.Shortcut.Common.CopyName}
                      />
                      <Action.CopyToClipboard
                        title="Copy Run Command"
                        content={`mise run ${task.name}`}
                        shortcut={Keyboard.Shortcut.Common.Copy}
                      />
                    </ActionPanel.Section>
                    <ActionPanel.Section>{listActions}</ActionPanel.Section>
                  </ActionPanel>
                }
              />
            );
          })}
        </List.Section>
      ))}
    </List>
  );
}
