import { Action, ActionPanel, Color, Icon, Keyboard, List } from "@raycast/api";
import { StateEmptyView } from "../lib/empty-view";
import { listTasks, validateTasks, type MiseTaskIssue } from "../lib/mise";
import { projectLabel } from "../lib/projects";
import { useProjectPromise } from "../lib/use-project";

function severityTag(severity: string) {
  const error = severity === "error";
  return { value: error ? "Error" : "Warning", color: error ? Color.Red : Color.Orange };
}

/** `mise tasks validate`: the problems of the task definitions, per task, or a clear all-valid state. */
export function TaskValidationView({
  project,
  cwd,
  monorepo,
}: {
  project: string;
  cwd?: string;
  /** a monorepo root lists the tasks of every project */
  monorepo: boolean;
}) {
  const { data, error, isLoading, revalidate } = useProjectPromise(
    async (dir) => ({
      validation: await validateTasks(dir),
      // hidden tasks are validated too, so look every task up to open the definition of the one an issue is about
      tasks: await listTasks(dir, true, monorepo).catch(() => []),
    }),
    cwd,
    // the empty view explains the failure; the generic "Failed to fetch latest data" toast would repeat it
    { onError: () => {} },
  );
  const validation = data?.validation;
  const tasks = data?.tasks ?? [];
  const validated = validation?.tasks_validated ?? 0;
  // mise validates the hierarchy of the folder it runs in: at a monorepo root, not the tasks of the other projects
  const partial = tasks.length > validated;

  const byTask = new Map<string, MiseTaskIssue[]>();
  for (const issue of validation?.issues ?? []) byTask.set(issue.task, [...(byTask.get(issue.task) ?? []), issue]);
  // tasks with errors first
  const sections = [...byTask.entries()].sort(
    ([an, a], [bn, b]) =>
      Number(b.some((i) => i.severity === "error")) - Number(a.some((i) => i.severity === "error")) ||
      an.localeCompare(bn),
  );

  const reload = (
    <Action
      title="Validate Again"
      icon={Icon.ArrowClockwise}
      shortcut={Keyboard.Shortcut.Common.Refresh}
      onAction={revalidate}
    />
  );

  return (
    <List isLoading={isLoading} navigationTitle="Task Validation" searchBarPlaceholder="Search Problems">
      {!isLoading && error ? (
        <StateEmptyView error={error} emptyTitle="Could Not Validate Tasks" onReload={revalidate} />
      ) : null}
      {!isLoading && !error && validation && validation.issues.length === 0 ? (
        <List.EmptyView
          icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
          title={
            partial
              ? `${validated} of ${tasks.length} Tasks Are Valid`
              : `All ${validated} ${validated === 1 ? "Task Is" : "Tasks Are"} Valid`
          }
          description={
            partial
              ? `mise found no problems in the ${validated} tasks it validated, but ${projectLabel(project)} lists ${tasks.length}. mise checks only the tasks of the folder it runs in and its parents, not those of other monorepo projects.`
              : `mise found no problems in the tasks of ${projectLabel(project)}.`
          }
          actions={<ActionPanel>{reload}</ActionPanel>}
        />
      ) : null}
      {partial && validation && validation.issues.length > 0 ? (
        <List.Section title="Validation Limit">
          <List.Item
            icon={Icon.Info}
            title={`Validated ${validated} of ${tasks.length} Tasks`}
            subtitle="mise checks only the tasks of the folder it runs in and its parents, not other monorepo projects"
            actions={<ActionPanel>{reload}</ActionPanel>}
          />
        </List.Section>
      ) : null}
      {sections.map(([name, issues]) => {
        const task = tasks.find((t) => t.name === name);
        const file = task ? (task.file ?? task.source) : undefined;
        return (
          <List.Section key={name} title={name} subtitle={`${issues.length}`}>
            {issues.map((issue, index) => (
              <List.Item
                key={`${issue.category}:${index}`}
                icon={
                  issue.severity === "error"
                    ? { source: Icon.XMarkCircle, tintColor: Color.Red }
                    : { source: Icon.ExclamationMark, tintColor: Color.Orange }
                }
                title={issue.message}
                subtitle={issue.details ?? undefined}
                accessories={[{ tag: severityTag(issue.severity) }, { text: issue.category }]}
                actions={
                  <ActionPanel>
                    {file ? (
                      task?.file ? (
                        // a file task is an executable script; opening it directly could run it
                        <Action.OpenWith title="Open Task Definition with" path={file} />
                      ) : (
                        <Action.Open title="Open Task Definition" target={file} />
                      )
                    ) : null}
                    <Action.CopyToClipboard
                      title="Copy Problem"
                      content={`${issue.task}: ${issue.message}${issue.details ? ` (${issue.details})` : ""}`}
                    />
                    {reload}
                  </ActionPanel>
                }
              />
            ))}
          </List.Section>
        );
      })}
    </List>
  );
}
