import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  Icon,
  Keyboard,
  List,
  open,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { showFailureToast, usePromise } from "@raycast/utils";
import { StateEmptyView } from "../lib/empty-view";
import { BootstrapEntry, getBootstrapStatus, locateDefinition, stateKind } from "../lib/bootstrap";
import { projectLabel, tildify } from "../lib/projects";
import { StreamedRun } from "./StreamedRun";

/** The plan, dry run and apply actions; apply asks first. Shared by the project list and the status view. */
export function BootstrapActions({
  project,
  cwd,
  onApplied,
}: {
  project: string;
  cwd?: string;
  /** called when Run Bootstrap finished successfully, so a status list can reload */
  onApplied?: () => void;
}) {
  const { push } = useNavigation();
  const run = (title: string, args: string[], onSuccess?: () => void) => (
    <StreamedRun title={title} args={args} cwd={cwd} project={project} onSuccess={onSuccess} />
  );
  return (
    <ActionPanel.Section title="Bootstrap">
      <Action.Push
        title="Show Bootstrap Plan"
        icon={Icon.List}
        target={run("mise bootstrap plan", ["bootstrap", "plan"])}
      />
      <Action.Push
        title="Bootstrap Dry Run"
        icon={Icon.Eye}
        target={run("mise bootstrap --dry-run", ["bootstrap", "--dry-run"])}
      />
      <Action
        title="Run Bootstrap"
        icon={Icon.Hammer}
        style={Action.Style.Destructive}
        onAction={async () => {
          const confirmed = await confirmAlert({
            title: "Run mise bootstrap?",
            message:
              "Bootstrap applies everything your config declares under [bootstrap]: packages, files, services and more. Check the plan or a dry run first.",
            primaryAction: { title: "Run Bootstrap", style: Alert.ActionStyle.Destructive },
          });
          if (confirmed) push(run("mise bootstrap", ["bootstrap", "--yes"], onApplied));
        }}
      />
    </ActionPanel.Section>
  );
}

const KIND_COLOR = { ok: Color.Green, neutral: Color.SecondaryText, pending: Color.Orange } as const;

function OpenDefinition({ entry, cwd }: { entry: BootstrapEntry; cwd: string }) {
  return (
    <Action
      title="Open Entry Definition"
      icon={Icon.Document}
      shortcut={Keyboard.Shortcut.Common.Open}
      onAction={async () => {
        try {
          const location = await locateDefinition(entry, cwd);
          if (!location) throw new Error(`${entry.label} is not written in a config file of this project.`);
          await open(location.file);
          await showToast({
            style: Toast.Style.Success,
            title: `Opened ${tildify(location.file)}`,
            // Raycast cannot jump to a line, so say where to look
            message: location.line
              ? `${entry.label} is on line ${location.line}`
              : `${entry.label} was not found in it`,
          });
        } catch (error) {
          await showFailureToast(error, { title: `Could not open the definition of ${entry.label}` });
        }
      }}
    />
  );
}

/** The `[bootstrap]` entries of a project and whether each one already matches the config. */
export function BootstrapStatus({ project, cwd }: { project: string; cwd: string }) {
  const { isLoading, data, error, revalidate } = usePromise(getBootstrapStatus, [cwd]);

  return (
    <List
      isLoading={isLoading}
      navigationTitle={`Bootstrap: ${projectLabel(project)}`}
      searchBarPlaceholder="Filter entries…"
    >
      {!isLoading && (error || (data && data.length === 0)) ? (
        <StateEmptyView
          error={error}
          emptyTitle="No Bootstrap Entries"
          emptyDescription="Declare what to set up under [bootstrap], [dotfiles] or [tools] in mise.toml."
          onReload={revalidate}
        />
      ) : null}
      {data?.map((section) => {
        const pending = section.entries.filter((e) => stateKind(e.state) === "pending").length;
        return (
          <List.Section
            key={section.label}
            title={section.label}
            subtitle={pending > 0 ? `${pending} to apply of ${section.entries.length}` : String(section.entries.length)}
          >
            {section.entries.map((entry) => {
              const kind = stateKind(entry.state);
              return (
                <List.Item
                  key={entry.id}
                  icon={{
                    source: kind === "ok" ? Icon.CheckCircle : kind === "pending" ? Icon.CircleProgress50 : Icon.Circle,
                    tintColor: KIND_COLOR[kind],
                  }}
                  title={entry.label}
                  subtitle={entry.detail}
                  accessories={[
                    { tag: { value: entry.state, color: KIND_COLOR[kind] }, tooltip: entry.facts.join("\n") },
                  ]}
                  actions={
                    <ActionPanel>
                      <OpenDefinition entry={entry} cwd={cwd} />
                      <Action.CopyToClipboard title="Copy Entry Name" content={entry.label} />
                      <BootstrapActions project={project} cwd={cwd} onApplied={revalidate} />
                      <ActionPanel.Section>
                        <Action
                          title="Reload"
                          icon={Icon.ArrowClockwise}
                          shortcut={Keyboard.Shortcut.Common.Refresh}
                          onAction={revalidate}
                        />
                      </ActionPanel.Section>
                    </ActionPanel>
                  }
                />
              );
            })}
          </List.Section>
        );
      })}
    </List>
  );
}
