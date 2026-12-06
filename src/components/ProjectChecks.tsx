import { Action, ActionPanel, Color, Icon, Keyboard, List } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { StateEmptyView } from "../lib/empty-view";
import { getProjectChecks, MiseDoctorCheck } from "../lib/mise";
import { projectLabel, tildify } from "../lib/projects";
import { StreamedRun } from "./StreamedRun";

const STATUS: Record<MiseDoctorCheck["status"], { label: string; icon: Icon; color: Color }> = {
  pass: { label: "Passed", icon: Icon.CheckCircle, color: Color.Green },
  fail: { label: "Failed", icon: Icon.XMarkCircle, color: Color.Red },
  error: { label: "Error", icon: Icon.XMarkCircle, color: Color.Red },
  blocked: { label: "Blocked", icon: Icon.ExclamationMark, color: Color.Orange },
  skipped: { label: "Skipped", icon: Icon.MinusCircle, color: Color.SecondaryText },
};

function checkMarkdown(check: MiseDoctorCheck): string {
  return [
    `# ${check.name}`,
    check.description ?? "",
    `**${STATUS[check.status].label}**${check.message ? `: ${check.message}` : ""}`,
    check.hint ? `**Fix:** ${check.hint}` : "",
    `Declared in \`${tildify(check.source)}\``,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** `mise doctor project` as a list: each `[doctor.checks.<name>]` with how it went and how to fix it. */
export function ProjectChecks({ project, cwd }: { project: string; cwd: string }) {
  const { isLoading, data, error, revalidate } = usePromise(getProjectChecks, [cwd]);

  const checks = data?.checks ?? [];
  const problems = checks.filter((c) => c.status === "fail" || c.status === "error").length;
  const empty = !error && data && checks.length === 0 && data.errors.length === 0;

  const raw = (
    <Action.Push
      title="Show Raw Output"
      icon={Icon.Terminal}
      target={<StreamedRun title="mise doctor project" args={["doctor", "project"]} cwd={cwd} project={project} />}
    />
  );
  const reload = (
    <Action
      title="Reload"
      icon={Icon.ArrowClockwise}
      shortcut={Keyboard.Shortcut.Common.Refresh}
      onAction={revalidate}
    />
  );

  return (
    <List
      isLoading={isLoading}
      isShowingDetail={checks.length > 0}
      navigationTitle={`Project Checks: ${projectLabel(project)}`}
      searchBarPlaceholder="Filter checks…"
    >
      {!isLoading && (error || empty) ? (
        <StateEmptyView
          error={error}
          emptyTitle="No Project Checks"
          emptyDescription="Declare checks under [doctor.checks.<name>] in mise.toml."
          onReload={revalidate}
          extraActions={raw}
        />
      ) : null}
      {data && data.errors.length > 0 ? (
        <List.Section title="Could Not Run Checks">
          {data.errors.map((message, index) => (
            <List.Item
              key={index}
              icon={{ source: Icon.Warning, tintColor: Color.Red }}
              title={message.split("\n")[0]}
              actions={
                <ActionPanel>
                  {raw}
                  <Action.CopyToClipboard title="Copy Error" content={message} />
                  {reload}
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
      ) : null}
      {checks.length > 0 ? (
        <List.Section
          title="Checks"
          subtitle={problems > 0 ? `${problems} of ${checks.length} failed` : `${checks.length} checked`}
        >
          {checks.map((check) => {
            const status = STATUS[check.status];
            return (
              <List.Item
                key={`${check.source}:${check.name}`}
                icon={{ source: status.icon, tintColor: status.color }}
                title={check.name}
                accessories={[{ tag: { value: status.label, color: status.color } }]}
                detail={<List.Item.Detail markdown={checkMarkdown(check)} />}
                actions={
                  <ActionPanel>
                    <Action.Open title="Open Check Definition" target={check.source} />
                    {raw}
                    {check.hint ? <Action.CopyToClipboard title="Copy Fix Hint" content={check.hint} /> : null}
                    {reload}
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
