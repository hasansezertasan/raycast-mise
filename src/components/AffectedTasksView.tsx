import { Action, ActionPanel, Form, Icon, Keyboard, List, useNavigation } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { StateEmptyView } from "../lib/empty-view";
import { affectedFlags, listAffected, type MiseAffectedReason } from "../lib/mise";
import { projectLabel } from "../lib/projects";
import { StreamedRun } from "./StreamedRun";

const ALL_TASKS = "*";

function reasonText(reason: MiseAffectedReason): string {
  switch (reason.type) {
    case "changed-path":
    case "changed-source":
      return `Changed: ${reason.path ?? "a file"}`;
    case "dependent":
      return `Depends on ${reason.dependency ?? "an affected project"}`;
    case "no-sources":
      return "Declares no sources";
    default:
      return reason.type;
  }
}

function reasonsText(reasons?: MiseAffectedReason[]): string | undefined {
  if (!reasons || reasons.length === 0) return undefined;
  const [first, ...rest] = reasons;
  return rest.length > 0 ? `${reasonText(first)} (+${rest.length})` : reasonText(first);
}

function BaseForm({ base, onSubmit }: { base: string; onSubmit: (base: string) => void }) {
  const { pop } = useNavigation();
  return (
    <Form
      navigationTitle="Base Revision"
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Use Base Revision"
            icon={Icon.Check}
            onSubmit={(values: { base: string }) => {
              onSubmit(values.base.trim());
              pop();
            }}
          />
        </ActionPanel>
      }
    >
      <Form.TextField
        id="base"
        title="Base Revision"
        placeholder="HEAD~1"
        defaultValue={base}
        info="Any git revision: a branch (main), a tag or a commit. Leave it empty for the mise default (MISE_AFFECTED_BASE, CI metadata, or HEAD~1)."
      />
      <Form.Description text="Use HEAD to count only staged, unstaged and untracked changes. Changes since the base count as well as the working tree." />
    </Form>
  );
}

/**
 * What `mise run --affected` would run for the git changes of a project, from the JSON preview (nothing runs
 * until you choose to). Works in a monorepo (affected projects) and in a plain git repository (tasks whose
 * sources changed, and tasks without sources).
 */
export function AffectedTasksView({
  project,
  cwd,
  taskNames,
}: {
  project: string;
  cwd?: string;
  /** task names without their monorepo project, for the task filter */
  taskNames: string[];
}) {
  const [task, setTask] = useState(ALL_TASKS);
  const [base, setBase] = useState("");
  const { data, error, isLoading, revalidate } = usePromise(
    (name: string, rev: string, dir: string | undefined) => listAffected(name, rev, dir),
    [task, base, cwd],
    // the empty view explains the failure; the generic "Failed to fetch latest data" toast would repeat it
    { onError: () => {} },
  );
  // never describe the previous selection while a new one loads
  const loaded = isLoading ? undefined : data;

  const run = (
    <Action.Push
      title={task === ALL_TASKS ? "Run All Affected Tasks" : `Run ${task} in Affected Projects`}
      icon={Icon.Play}
      target={
        <StreamedRun
          title={`mise run ${affectedFlags(base).join(" ")} ${task}`}
          args={["run", ...affectedFlags(base), task]}
          cwd={cwd}
          project={project}
        />
      }
    />
  );
  const common = (
    <>
      <Action.Push
        title="Set Base Revision"
        icon={Icon.Pencil}
        shortcut={{ macOS: { modifiers: ["cmd"], key: "b" }, Windows: { modifiers: ["ctrl"], key: "b" } }}
        target={<BaseForm base={base} onSubmit={setBase} />}
      />
      <Action
        title="Reload"
        icon={Icon.ArrowClockwise}
        shortcut={Keyboard.Shortcut.Common.Refresh}
        onAction={revalidate}
      />
    </>
  );

  const message = error?.message ?? "";
  // mise names the revisions it compared: "git diff for <base>...<head> failed"
  const failedBase = message.match(/git diff for (.+?)\.\.\.\S+ failed/i)?.[1];
  const gitProblem = /needs a Git repository/i.test(message)
    ? {
        title: "Not a Git Repository",
        description: `mise compares git changes to find what is affected, and ${projectLabel(project)} is not inside a git repository.`,
      }
    : /git diff for/i.test(message)
      ? {
          title: "Could Not Compare Git Revisions",
          description: `The base revision ${failedBase ?? (base || "the default")} could not be compared. It may not exist, for example in a repository with one commit. Set another base revision, or HEAD for uncommitted changes only.`,
        }
      : undefined;

  const projects = loaded?.projects ?? [];
  const tasks = loaded?.tasks ?? [];
  return (
    <List
      isLoading={isLoading}
      navigationTitle="Affected Tasks"
      searchBarPlaceholder="Search Affected Projects and Tasks"
      searchBarAccessory={
        <List.Dropdown tooltip="Task" value={task} onChange={setTask}>
          <List.Dropdown.Item title="All Tasks" value={ALL_TASKS} />
          <List.Dropdown.Section title="Tasks">
            {taskNames.map((name) => (
              <List.Dropdown.Item key={name} title={name} value={name} />
            ))}
          </List.Dropdown.Section>
        </List.Dropdown>
      }
    >
      {!isLoading && error && gitProblem ? (
        <List.EmptyView
          icon={Icon.XMarkCircle}
          title={gitProblem.title}
          description={gitProblem.description}
          actions={<ActionPanel>{common}</ActionPanel>}
        />
      ) : null}
      {!isLoading && !gitProblem ? (
        <StateEmptyView
          error={error}
          emptyTitle="Nothing Is Affected"
          emptyDescription={`No task of ${projectLabel(project)} is affected by the git changes since ${loaded?.base ?? "the base revision"}. Set another base revision to compare other changes.`}
          onReload={revalidate}
          extraActions={common}
        />
      ) : null}
      {projects.length > 0 ? (
        <List.Section title="Affected Projects" subtitle={`${projects.length}`}>
          {projects.map((p) => (
            <List.Item
              key={p.id}
              icon={Icon.Folder}
              title={p.id}
              subtitle={p.root === "." ? "monorepo root" : p.root}
              accessories={[{ text: reasonsText(p.reasons), tooltip: p.reasons?.map(reasonText).join("\n") }]}
              actions={
                <ActionPanel>
                  {run}
                  <Action.CopyToClipboard title="Copy Project ID" content={p.id} />
                  {common}
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
      ) : null}
      {tasks.length > 0 ? (
        <List.Section title="Tasks That Would Run" subtitle={`${tasks.length}`}>
          {tasks.map((t) => {
            const deps = t.dependencies ?? [];
            const accessories: List.Item.Accessory[] = [];
            const reasons = reasonsText(t.reasons);
            if (reasons) accessories.push({ text: reasons, tooltip: t.reasons?.map(reasonText).join("\n") });
            if (deps.length > 0)
              accessories.push({
                icon: Icon.Network,
                text: String(deps.length),
                tooltip: `Also runs ${deps.map((d) => d.name).join(", ")}`,
              });
            return (
              <List.Item
                key={t.name}
                icon={Icon.Terminal}
                title={t.name}
                subtitle={t.projects?.join(", ")}
                accessories={accessories}
                actions={
                  <ActionPanel>
                    {run}
                    <Action.CopyToClipboard title="Copy Task Name" content={t.name} />
                    {common}
                  </ActionPanel>
                }
              />
            );
          })}
        </List.Section>
      ) : null}
    </List>
  );
}
