import { Action, ActionPanel, Alert, Color, confirmAlert, Icon, Keyboard, List, showToast, Toast } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import { useEffect } from "react";
import { StreamedRun } from "./components/StreamedRun";
import { ProjectDropdown } from "./components/ProjectDropdown";
import { StateEmptyView } from "./lib/empty-view";
import {
  DaemonGroup,
  daemonFolders,
  daemonGroupAction,
  getSupervisorInfo,
  inGroup,
  isFailedStatus,
  isRunningStatus,
  listDaemonGroups,
  resetDaemonData,
  resettableDataDir,
  setDaemonEnabled,
  SupervisorInfo,
} from "./lib/daemons";
import { DAEMON_ENV, daemonAction, listDaemons, MiseDaemon } from "./lib/mise";
import { tildify } from "./lib/projects";
import { useProject, useProjectPromise } from "./lib/use-project";

type DaemonAction = "start" | "stop" | "restart";

const PAST: Record<DaemonAction, string> = { start: "Started", stop: "Stopped", restart: "Restarted" };
const PRESENT: Record<DaemonAction, string> = { start: "Starting", stop: "Stopping", restart: "Restarting" };

function statusTag(status: string): List.Item.Accessory {
  const s = status.toLowerCase();
  const color = /running|up|ready/.test(s)
    ? Color.Green
    : /fail|error|crash/.test(s)
      ? Color.Red
      : /start|wait|pending/.test(s)
        ? Color.Yellow
        : Color.SecondaryText;
  return { tag: { value: status, color } };
}

interface LoadedDaemons {
  daemons: MiseDaemon[];
  groups: DaemonGroup[];
  /** why the groups could not be read; the daemons are still listed */
  groupsError: string | undefined;
  supervisor: SupervisorInfo | undefined;
}

async function loadDaemons(cwd: string | undefined): Promise<LoadedDaemons> {
  if (!cwd) return { daemons: [], groups: [], groupsError: undefined, supervisor: undefined };
  const daemons = await listDaemons(cwd);
  const [groups, supervisor] = await Promise.all([
    listDaemonGroups(cwd).then(
      (groups) => ({ groups, groupsError: undefined as string | undefined }),
      (error: Error) => ({ groups: [] as DaemonGroup[], groupsError: error.message as string | undefined }),
    ),
    getSupervisorInfo(cwd),
  ]);
  return { daemons, ...groups, supervisor };
}

type GroupAction = "start" | "stop" | "restart";

/** The groups of a project with the daemons they list, and actions on the whole group. */
function DaemonGroups({
  groups,
  daemons,
  error,
  act,
}: {
  groups: DaemonGroup[];
  daemons: MiseDaemon[];
  error?: string;
  act: (action: GroupAction, group: string) => Promise<void>;
}) {
  return (
    <List navigationTitle="Daemon Groups" searchBarPlaceholder="Filter groups…">
      <List.EmptyView
        icon={error ? Icon.Warning : Icon.Layers}
        title={error ? "Could Not Read Daemon Groups" : "No Daemon Groups"}
        description={error ?? "Declare groups under [daemon_groups] in mise.toml."}
      />
      {groups.map((group) => {
        const members = daemons.filter((d) => inGroup(group, d));
        const unknown = group.members.filter((m) => !daemons.some((d) => d.name === m || d.id === m));
        return (
          <List.Item
            key={group.name}
            icon={Icon.Layers}
            title={group.name}
            subtitle={group.members.join(", ")}
            accessories={[
              ...(unknown.length
                ? [{ icon: Icon.Warning, tooltip: `Not a daemon of this project: ${unknown.join(", ")}` }]
                : []),
              { text: `${members.length} found`, tooltip: "Daemons of this project the group lists" },
            ]}
            actions={
              <ActionPanel>
                <Action title="Start Group" icon={Icon.Play} onAction={() => act("start", group.name)} />
                <Action title="Restart Group" icon={Icon.RotateClockwise} onAction={() => act("restart", group.name)} />
                <Action
                  title="Stop Group"
                  icon={Icon.Stop}
                  style={Action.Style.Destructive}
                  onAction={() => act("stop", group.name)}
                />
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}

export default function Command() {
  const { project, setProject, cwd, projects } = useProject();
  const { isLoading, data: loaded, error, revalidate } = useProjectPromise(loadDaemons, cwd);
  const data = loaded?.daemons;
  const groups = loaded?.groups ?? [];
  const supervisor = loaded?.supervisor;

  useEffect(() => {
    if (loaded?.groupsError) {
      showToast({ style: Toast.Style.Failure, title: "Could not read daemon groups", message: loaded.groupsError });
    }
  }, [loaded?.groupsError]);

  async function act(action: DaemonAction, daemon?: MiseDaemon, group?: string) {
    if (!cwd) return;
    const label = group ? `group ${group}` : daemon ? daemon.name : "all daemons";
    const toast = await showToast({ style: Toast.Style.Animated, title: `${PRESENT[action]} ${label}…` });
    try {
      if (group) await daemonGroupAction(action, cwd, group);
      else await daemonAction(action, cwd, daemon ? { id: daemon.id } : undefined);
      toast.style = Toast.Style.Success;
      toast.title = `${PAST[action]} ${label}`;
    } catch (e) {
      toast.hide();
      await showFailureToast(e, { title: `Could not ${action} ${label}` });
    }
    revalidate();
  }

  async function toggleEnabled(daemon: MiseDaemon, enabled: boolean) {
    if (!cwd) return;
    try {
      await setDaemonEnabled(cwd, daemon.id, enabled);
      await showToast({ style: Toast.Style.Success, title: `${enabled ? "Enabled" : "Disabled"} ${daemon.name}` });
    } catch (e) {
      await showFailureToast(e, { title: `Could not ${enabled ? "enable" : "disable"} ${daemon.name}` });
    }
    revalidate();
  }

  async function resetData(daemon: MiseDaemon) {
    if (!cwd) return;
    const dataDir = await resettableDataDir(daemon, cwd);
    if (!dataDir) {
      await showToast({
        style: Toast.Style.Failure,
        title: `Cannot reset ${daemon.name}`,
        message: "It has no data folder that is safe to delete.",
      });
      return;
    }
    const size = daemon.data_size_human ? ` (${daemon.data_size_human})` : "";
    const confirmed = await confirmAlert({
      title: `Reset the data of ${daemon.name}?`,
      message: `This stops ${daemon.name}, deletes ${tildify(dataDir)}${size} and starts it again with fresh data. It cannot be undone.`,
      primaryAction: { title: "Reset Data", style: Alert.ActionStyle.Destructive },
    });
    if (!confirmed) return;
    const toast = await showToast({ style: Toast.Style.Animated, title: `Resetting ${daemon.name}…` });
    try {
      await resetDaemonData(daemon, cwd);
      toast.style = Toast.Style.Success;
      toast.title = `Reset the data of ${daemon.name}`;
    } catch (e) {
      toast.hide();
      await showFailureToast(e, { title: `Could not reset ${daemon.name}` });
    }
    revalidate();
  }

  const reload = (
    <Action
      title="Reload"
      icon={Icon.ArrowClockwise}
      shortcut={Keyboard.Shortcut.Common.Refresh}
      onAction={revalidate}
    />
  );

  const allActions = cwd ? (
    <ActionPanel.Section title="All Daemons">
      <Action.Push
        title="Show Daemon Groups"
        icon={Icon.Layers}
        target={
          <DaemonGroups
            groups={groups}
            daemons={data ?? []}
            error={loaded?.groupsError}
            act={(action, group) => act(action, undefined, group)}
          />
        }
      />
      <Action title="Start All Daemons" icon={Icon.Play} onAction={() => act("start")} />
      <Action title="Restart All Daemons" icon={Icon.RotateClockwise} onAction={() => act("restart")} />
      <Action
        title="Stop All Daemons"
        icon={Icon.Stop}
        style={Action.Style.Destructive}
        onAction={async () => {
          const confirmed = await confirmAlert({
            title: "Stop all daemons of this project?",
            primaryAction: { title: "Stop All", style: Alert.ActionStyle.Destructive },
          });
          if (confirmed) await act("stop");
        }}
      />
    </ActionPanel.Section>
  ) : null;

  function emptyView() {
    // with daemons listed, an empty screen means the search filtered them; Raycast shows "No Results"
    if (isLoading || (!error && data && data.length > 0)) return null;
    if (!cwd) {
      return (
        <List.EmptyView
          icon={Icon.Folder}
          title="Choose a Project"
          description="Daemons belong to a project. Pick one in the dropdown."
        />
      );
    }
    return (
      <StateEmptyView
        error={error}
        emptyTitle="No Daemons"
        emptyDescription="Declare daemons under [daemons] in mise.toml."
        onReload={revalidate}
      />
    );
  }

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Filter daemons…"
      searchBarAccessory={<ProjectDropdown project={project} projects={projects} onChange={setProject} />}
    >
      {emptyView()}
      {data?.map((daemon) => {
        const running = isRunningStatus(daemon.status);
        const reported = supervisor?.daemons.get(daemon.id);
        const disabled = reported?.disabled === true;
        const failure =
          daemon.error ??
          // pitchfork keeps the last error after a daemon recovered
          (isFailedStatus(daemon.status) ? reported?.error : undefined) ??
          (isFailedStatus(daemon.status) ? `The daemon ended with status ${daemon.status}.` : undefined);
        const memberOf = groups.filter((g) => inGroup(g, daemon));
        const folders = daemonFolders(daemon);
        return (
          <List.Item
            key={daemon.id}
            icon={Icon.HardDrive}
            title={daemon.name}
            subtitle={daemon.preset ?? daemon.run}
            accessories={[
              ...(daemon.port ? [{ text: `:${daemon.port}`, tooltip: "Port" }] : []),
              ...(memberOf.length
                ? [{ icon: Icon.Layers, text: memberOf.map((g) => g.name).join(", "), tooltip: "Groups" }]
                : []),
              ...(disabled
                ? [{ tag: { value: "Disabled", color: Color.Orange }, tooltip: "pitchfork does not start it" }]
                : []),
              ...(failure ? [{ icon: { source: Icon.Warning, tintColor: Color.Red }, tooltip: failure }] : []),
              statusTag(daemon.status),
            ]}
            actions={
              <ActionPanel>
                <ActionPanel.Section title={daemon.name}>
                  {running ? (
                    <Action
                      title="Restart Daemon"
                      icon={Icon.RotateClockwise}
                      onAction={() => act("restart", daemon)}
                    />
                  ) : (
                    <Action title="Start Daemon" icon={Icon.Play} onAction={() => act("start", daemon)} />
                  )}
                  {running ? (
                    <Action
                      title="Stop Daemon"
                      icon={Icon.Stop}
                      style={Action.Style.Destructive}
                      onAction={() => act("stop", daemon)}
                    />
                  ) : null}
                  <Action.Push
                    title="Show Logs"
                    icon={Icon.Terminal}
                    target={
                      <StreamedRun
                        title={`mise daemons logs ${daemon.name}`}
                        args={["daemons", "logs", daemon.id, "-n", "200"]}
                        cwd={cwd}
                        env={DAEMON_ENV}
                        project={project}
                      />
                    }
                  />
                  {supervisor?.up ? (
                    <Action
                      title={disabled ? "Enable Daemon" : "Disable Daemon"}
                      icon={disabled ? Icon.CheckCircle : Icon.XMarkCircle}
                      onAction={() => toggleEnabled(daemon, disabled)}
                    />
                  ) : null}
                  {memberOf.map((g) => (
                    <Action
                      key={g.name}
                      title={`Restart Group ${g.name}`}
                      icon={Icon.Layers}
                      onAction={() => act("restart", undefined, g.name)}
                    />
                  ))}
                  {daemon.url ? <Action.OpenInBrowser url={daemon.url} /> : null}
                  {daemon.url ? (
                    <Action.CopyToClipboard
                      title="Copy URL"
                      content={daemon.url}
                      shortcut={Keyboard.Shortcut.Common.CopyName}
                    />
                  ) : null}
                  {folders.data ? <Action.ShowInFinder title="Reveal Daemon Data" path={folders.data} /> : null}
                  {folders.state ? (
                    <Action.ShowInFinder title="Reveal Daemon State Folder" path={folders.state} />
                  ) : null}
                  {daemon.data_dir ? (
                    <Action
                      title="Reset Daemon Data"
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      onAction={() => resetData(daemon)}
                    />
                  ) : null}
                  {daemon.source ? <Action.Open title="Open Daemon Definition" target={daemon.source} /> : null}
                  {daemon.source ? (
                    <Action.ShowInFinder path={daemon.source} title={`Show ${tildify(daemon.source)} in Finder`} />
                  ) : null}
                </ActionPanel.Section>
                {allActions}
                <ActionPanel.Section>
                  <Action.Push
                    title="Show Daemon Status"
                    icon={Icon.Info}
                    target={
                      <StreamedRun
                        title="mise daemons status"
                        args={["daemons", "status"]}
                        cwd={cwd}
                        env={DAEMON_ENV}
                        project={project}
                      />
                    }
                  />
                  {supervisor?.webUi ? (
                    <Action.OpenInBrowser title="Open Pitchfork Web UI" url={supervisor.webUi} icon={Icon.Globe} />
                  ) : null}
                  {reload}
                </ActionPanel.Section>
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}
