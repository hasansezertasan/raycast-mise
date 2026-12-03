import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  Form,
  Icon,
  Keyboard,
  List,
  open,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { showFailureToast, usePromise } from "@raycast/utils";
import { useState } from "react";
import { ProjectDropdown } from "./components/ProjectDropdown";
import { StateEmptyView } from "./lib/empty-view";
import { globalConfigFile, isGlobalConfig, loadWriteTarget, shadowingSource } from "./lib/config-files";
import { runMise } from "./lib/mise";
import { configRoot, tildify } from "./lib/projects";
import {
  editableValue,
  formatSettingValue,
  listSettingRows,
  setSetting,
  settingsDocsUrl,
  SettingRow,
  unsetSetting,
} from "./lib/settings";
import { useProject, useProjectPromise } from "./lib/use-project";

export default function Command() {
  const { project, setProject, cwd, projects } = useProject();
  const { isLoading, data, error, revalidate } = useProjectPromise(listSettingRows, cwd);
  const [isShowingDetail, setIsShowingDetail] = useState(false);

  const rows = data ?? [];
  const configured = rows.filter((r) => r.source);
  const defaults = rows.filter((r) => !r.source);

  const renderRow = (row: SettingRow) => {
    const text = formatSettingValue(row.value);
    const accessories: List.Item.Accessory[] = [];
    if (!isShowingDetail) {
      accessories.push({ text: text.length > 40 ? `${text.slice(0, 40)}…` : text });
      if (row.source) accessories.push({ tag: { value: "Configured", color: Color.Green }, tooltip: row.source });
    }
    return (
      <List.Item
        key={row.key}
        icon={Icon.Cog}
        title={row.key}
        accessories={accessories}
        detail={
          <List.Item.Detail
            markdown={`## ${row.key}\n\n${row.description}\n\n\`\`\`json\n${JSON.stringify(row.value, null, 2) ?? ""}\n\`\`\``}
            metadata={
              <List.Item.Detail.Metadata>
                <List.Item.Detail.Metadata.Label title="Key" text={row.key} />
                <List.Item.Detail.Metadata.Label title="Type" text={row.type} />
                <List.Item.Detail.Metadata.Label title="Value" text={text || "(empty)"} />
                {row.source ? (
                  <List.Item.Detail.Metadata.Label title="Defined In" text={tildify(row.source)} />
                ) : (
                  <List.Item.Detail.Metadata.Label title="Defined In" text="Default" />
                )}
              </List.Item.Detail.Metadata>
            }
          />
        }
        actions={
          <ActionPanel>
            <ActionPanel.Section>
              <Action.Push
                title="Edit Setting"
                icon={Icon.Pencil}
                shortcut={Keyboard.Shortcut.Common.Edit}
                target={<EditSettingForm row={row} cwd={cwd} onDone={revalidate} />}
              />
              {row.source ? (
                <Action
                  title="Reset Setting"
                  icon={Icon.Trash}
                  style={Action.Style.Destructive}
                  shortcut={Keyboard.Shortcut.Common.Remove}
                  onAction={() => resetSetting(row, cwd, revalidate)}
                />
              ) : null}
            </ActionPanel.Section>
            <ActionPanel.Section>
              <Action.CopyToClipboard title="Copy Key" content={row.key} />
              <Action.CopyToClipboard title="Copy Value" content={text} />
              <Action.OpenInBrowser title="Open Settings Docs" url={settingsDocsUrl(row.key)} />
              {row.source ? <Action.Open title="Open Config File" target={row.source} /> : null}
            </ActionPanel.Section>
            <ActionPanel.Section>
              <Action
                title={isShowingDetail ? "Hide Details" : "Show Details"}
                icon={Icon.Sidebar}
                shortcut={{ macOS: { modifiers: ["cmd"], key: "d" }, Windows: { modifiers: ["ctrl"], key: "d" } }}
                onAction={() => setIsShowingDetail((v) => !v)}
              />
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
  };

  return (
    <List
      isLoading={isLoading}
      isShowingDetail={isShowingDetail}
      searchBarPlaceholder="Filter settings…"
      searchBarAccessory={<ProjectDropdown project={project} projects={projects} onChange={setProject} />}
    >
      {!isLoading && rows.length === 0 ? (
        <StateEmptyView error={error} emptyTitle="No Settings Found" onReload={revalidate} />
      ) : null}
      {configured.length > 0 ? (
        <List.Section title="Configured" subtitle={String(configured.length)}>
          {configured.map(renderRow)}
        </List.Section>
      ) : null}
      {defaults.length > 0 ? (
        <List.Section title="Defaults" subtitle={String(defaults.length)}>
          {defaults.map(renderRow)}
        </List.Section>
      ) : null}
    </List>
  );
}

async function resetSetting(row: SettingRow, cwd: string | undefined, onDone: () => void) {
  // `mise settings unset` edits the global config file or, with --local, the one file mise writes for the project,
  // so a setting defined anywhere else has to be removed by hand
  const local = !isGlobalConfig(row.source);
  const target = local && cwd ? await loadWriteTarget(cwd).catch(() => undefined) : undefined;
  const writable = local
    ? Boolean(row.source && row.source === target?.path)
    : !row.source || row.source === globalConfigFile();
  if (!writable) {
    await showToast({
      style: Toast.Style.Failure,
      title: `Cannot reset ${row.key} here`,
      message: row.source ? `It is set in ${tildify(row.source)}. Open that file to remove it.` : undefined,
      primaryAction: row.source ? { title: "Open Config File", onAction: () => open(row.source as string) } : undefined,
    });
    return;
  }
  const confirmed = await confirmAlert({
    title: `Reset ${row.key}?`,
    message: `This removes ${row.key} from ${local ? "the project config" : "the global config"}, so it falls back to its default.`,
    primaryAction: { title: "Reset Setting", style: Alert.ActionStyle.Destructive },
  });
  if (!confirmed) return;
  const toast = await showToast({ style: Toast.Style.Animated, title: `Resetting ${row.key}` });
  try {
    const lost = await unsetSetting(row.key, local, cwd);
    toast.style = Toast.Style.Success;
    toast.title = `Reset ${row.key}`;
    if (local && row.source) reportLostTrust(toast, lost, row.source, cwd, onDone);
    onDone();
  } catch (error) {
    await toast.hide();
    await showFailureToast(error, { title: `Could not reset ${row.key}` });
  }
}

/**
 * In paranoid mode, `mise settings set --local` makes mise stop trusting the file it writes.
 * Say so on the success toast, with an action to trust that file again. Another file that lost its trust
 * was changed by something else, so it is only named: trust it after reviewing it.
 */
function reportLostTrust(
  toast: Toast,
  lost: string[] | undefined,
  written: string | undefined,
  cwd: string | undefined,
  onDone: () => void,
) {
  if (lost === undefined) {
    toast.message = "Could not check whether mise still trusts the project config";
    return;
  }
  if (lost.length === 0) return;
  toast.message = `mise no longer trusts ${lost.map(tildify).join(", ")} (paranoid mode)`;
  // `mise trust --show` lists config folders, so the written file's entry is the file or its config folder
  const own = written ? lost.filter((path) => path === written || path === configRoot(written)) : [];
  if (own.length === 0) return;
  toast.primaryAction = {
    title: "Trust Config Again",
    onAction: async (t) => {
      try {
        for (const path of own) await runMise(["trust", path], { cwd });
        t.title = "Config trusted";
        t.message = undefined;
        t.primaryAction = undefined;
        onDone();
      } catch (error) {
        await t.hide();
        await showFailureToast(error, { title: "Could not trust the config" });
      }
    },
  };
}

function EditSettingForm({ row, cwd, onDone }: { row: SettingRow; cwd?: string; onDone: () => void }) {
  const { pop } = useNavigation();
  const isBoolean = row.type === "boolean";
  // edit the file the value comes from: a setting from the global config defaults to the global target
  const [target, setTarget] = useState(cwd && !(row.source && isGlobalConfig(row.source)) ? "project" : "global");
  // the file `--local` writes, which may be a parent folder's mise.toml, and the files that outrank it
  const { data: local, isLoading } = usePromise(
    async (dir: string | undefined) => (dir ? loadWriteTarget(dir) : undefined),
    [cwd],
  );
  const writesProject = Boolean(cwd) && target !== "global";
  const file = writesProject ? local?.path : globalConfigFile();
  // a value in a file mise ranks higher stays in effect whatever this form writes
  const shadow = writesProject
    ? local && shadowingSource(row.source, local.path, local.configs)
    : row.source && !isGlobalConfig(row.source)
      ? row.source
      : undefined;

  async function submit(values: { value?: string; checked?: boolean }) {
    const value = isBoolean ? String(Boolean(values.checked)) : (values.value ?? "");
    if (shadow) {
      const confirmed = await confirmAlert({
        title: `Save ${row.key} anyway?`,
        message: `${tildify(shadow)} also sets ${row.key} and takes precedence, so this change will not take effect until you remove it there.`,
        primaryAction: { title: "Save Anyway" },
      });
      if (!confirmed) return false;
    }
    const toast = await showToast({ style: Toast.Style.Animated, title: `Saving ${row.key}` });
    try {
      const lost = await setSetting(row.key, value, writesProject, cwd);
      toast.style = Toast.Style.Success;
      toast.title = `Saved ${row.key}`;
      if (file) toast.message = `In ${tildify(file)}`;
      if (writesProject) reportLostTrust(toast, lost, file, cwd, onDone);
      onDone();
      pop();
    } catch (error) {
      await toast.hide();
      await showFailureToast(error, { title: `Could not save ${row.key}` });
      return false;
    }
  }

  return (
    <Form
      navigationTitle={`Edit ${row.key}`}
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Save Setting" icon={Icon.Check} onSubmit={submit} />
          {shadow ? <Action.Open title="Open Config File That Wins" icon={Icon.Document} target={shadow} /> : null}
        </ActionPanel>
      }
    >
      <Form.Description title="Setting" text={`${row.key} (${row.type})\n${row.description}`} />
      {isBoolean ? (
        <Form.Checkbox id="checked" title="Value" label="Enabled" defaultValue={row.value === true} />
      ) : (
        <Form.TextField
          id="value"
          title="Value"
          defaultValue={editableValue(row)}
          info={row.type === "array" ? "Separate items with commas" : undefined}
        />
      )}
      {cwd ? (
        <Form.Dropdown id="target" title="Target" value={target} onChange={setTarget}>
          <Form.Dropdown.Item
            value="project"
            title={`Project Config (${local ? tildify(local.path) : tildify(cwd)})`}
          />
          <Form.Dropdown.Item value="global" title={`Global Config (${tildify(globalConfigFile())})`} />
        </Form.Dropdown>
      ) : (
        <Form.Description title="Target" text={`Global config (${tildify(globalConfigFile())})`} />
      )}
      {shadow ? (
        <Form.Description
          title="Warning"
          text={`${tildify(shadow)} also sets ${row.key} and takes precedence over ${file ? tildify(file) : "this file"}.`}
        />
      ) : null}
    </Form>
  );
}
