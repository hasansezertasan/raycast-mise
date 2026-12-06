import { Action, ActionPanel, Color, Icon, Keyboard, List } from "@raycast/api";
import { StateEmptyView } from "../lib/empty-view";
import { validateTasks, type MiseTask, type MiseTaskIssue } from "../lib/mise";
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
  tasks,
}: {
  project: string;
  cwd?: string;
  /** the listed tasks, to open the definition of the one an issue is about */
  tasks: MiseTask[];
}) {
  const { data, error, isLoading, revalidate } = useProjectPromise(validateTasks, cwd);

  const byTask = new Map<string, MiseTaskIssue[]>();
  for (const issue of data?.issues ?? []) byTask.set(issue.task, [...(byTask.get(issue.task) ?? []), issue]);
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
      {!isLoading && !error && data && data.issues.length === 0 ? (
        <List.EmptyView
          icon={{ source: Icon.CheckCircle, tintColor: Color.Green }}
          title={`All ${data.tasks_validated} ${data.tasks_validated === 1 ? "Task Is" : "Tasks Are"} Valid`}
          description={`mise found no problems in the tasks of ${projectLabel(project)}.`}
          actions={<ActionPanel>{reload}</ActionPanel>}
        />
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
