import {
  Action,
  ActionPanel,
  Form,
  Icon,
  open,
  popToRoot,
  showInFinder,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import { useState } from "react";
import { listTasks, runMise } from "./lib/mise";
import { configRoot, GLOBAL_PROJECT, projectCwd, projectLabel, tildify } from "./lib/projects";
import { createTask, validateTaskName, type TaskKind } from "./lib/tasks";
import { useProject, useProjectPromise } from "./lib/use-project";

interface FormValues {
  kind: TaskKind;
  project: string;
  name: string;
  description: string;
  run: string;
  depends: string[];
  hide: boolean;
}

export interface CreateTaskFormProps {
  /** project preselected in the form; defaults to the project chosen in the extension */
  project?: string;
  /** called after the task was created; the form then closes itself with a pop */
  onCreated?: () => void;
}

export function CreateTaskForm({ project: initialProject, onCreated }: CreateTaskFormProps) {
  const { project: currentProject, projects } = useProject();
  const { pop } = useNavigation();
  const [project, setProject] = useState<string>(initialProject ?? currentProject);
  const [kind, setKind] = useState<TaskKind>("toml");
  const [nameError, setNameError] = useState<string | undefined>();
  const [isSaving, setIsSaving] = useState(false);

  // only the selected project's tasks, so a dependency from the previous project cannot be picked
  const {
    data: existing = [],
    isLoading,
    error: loadError,
  } = useProjectPromise((cwd: string | undefined) => listTasks(cwd, true), projectCwd(project));
  const known = projects.some((p) => p.id === project);

  async function submit(values: FormValues, openAfter: boolean) {
    const name = values.name.trim();
    const error = validateTaskName(name, values.kind);
    if (error) {
      setNameError(error);
      return;
    }
    // the dependencies are checked against the project's tasks, so wait until they are known
    if (values.depends.length > 0 && (isLoading || loadError)) {
      await showToast({
        style: Toast.Style.Failure,
        title: isLoading ? "Still loading the project's tasks" : "Could not load the project's tasks",
        message: "Try again to keep the dependencies.",
      });
      return;
    }
    setIsSaving(true);
    try {
      const { path, lostTrust } = await createTask({
        kind: values.kind,
        name,
        description: values.description.trim() || undefined,
        run: values.run,
        // the picker keeps tags picked before the project changed; keep only this project's tasks
        depends: values.depends.filter((d) => existing.some((t) => t.name === d)),
        hide: values.hide,
        cwd: projectCwd(values.project),
      });
      // a file task is an executable script: `open` could run it, so reveal it instead
      const reveal = () => (values.kind === "file" ? showInFinder(path) : open(path));
      if (openAfter) await reveal();
      const cwd = projectCwd(values.project);
      // the trust entry of the file the task went into (a config folder in `mise trust --show`)
      const own = (lostTrust ?? []).filter((p) => p === path || p === configRoot(path));
      await showToast({
        style: Toast.Style.Success,
        title: "Created Task",
        message:
          lostTrust === undefined
            ? `${name} in ${tildify(path)}. Could not check whether mise still trusts it.`
            : lostTrust.length > 0
              ? `${name} in ${tildify(path)}. mise no longer trusts ${lostTrust.map(tildify).join(", ")} (paranoid mode).`
              : `${name} in ${tildify(path)}`,
        primaryAction: {
          title: values.kind === "file" ? "Show in Finder" : "Open Task Definition",
          onAction: () => reveal(),
        },
        secondaryAction:
          own.length > 0
            ? {
                title: "Trust Config Again",
                onAction: async (t) => {
                  try {
                    for (const p of own) await runMise(["trust", p], { cwd });
                    t.title = "Config trusted";
                    t.message = undefined;
                    t.secondaryAction = undefined;
                  } catch (error) {
                    await t.hide();
                    await showFailureToast(error, { title: "Could not trust the config" });
                  }
                },
              }
            : undefined,
      });
      if (onCreated) {
        onCreated();
        pop();
      } else {
        await popToRoot({ clearSearchBar: true });
      }
    } catch (e) {
      await showFailureToast(e, { title: "Could Not Create Task" });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Form
      // only when pushed from Run Task; a root view must not set its own title
      navigationTitle={onCreated ? "Create Task" : undefined}
      isLoading={isLoading || isSaving}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Create Task" icon={Icon.Plus} onSubmit={(v: FormValues) => submit(v, false)} />
          <Action.SubmitForm
            title="Create Task and Open Definition"
            icon={Icon.Document}
            onSubmit={(v: FormValues) => submit(v, true)}
          />
        </ActionPanel>
      }
    >
      <Form.Dropdown id="project" title="Project" value={project} onChange={setProject}>
        <Form.Dropdown.Item title="Global" value={GLOBAL_PROJECT} icon={Icon.Globe} />
        {!known && project !== GLOBAL_PROJECT ? (
          <Form.Dropdown.Item title={projectLabel(project)} value={project} icon={Icon.Folder} />
        ) : null}
        {projects
          .filter((p) => p.id !== GLOBAL_PROJECT)
          .map((p) => (
            <Form.Dropdown.Item key={p.id} title={p.name} value={p.id} icon={Icon.Folder} />
          ))}
      </Form.Dropdown>
      <Form.Dropdown
        id="kind"
        title="Type"
        value={kind}
        onChange={(v) => {
          setKind(v as TaskKind);
          setNameError(undefined);
        }}
        info="A TOML task goes into the config file mise writes for the project, which is a parent folder's mise.toml when the folder has none. A file task is an executable script in mise-tasks/."
      >
        <Form.Dropdown.Item title="TOML Task" value="toml" icon={Icon.Document} />
        <Form.Dropdown.Item title="File Task" value="file" icon={Icon.Terminal} />
      </Form.Dropdown>
      <Form.TextField
        id="name"
        title="Name"
        placeholder={kind === "file" ? "build or test:unit" : "build"}
        error={nameError}
        onChange={() => setNameError(undefined)}
        info={kind === "file" ? "Use : for nested tasks. They become subfolders of mise-tasks/." : undefined}
      />
      <Form.TextField id="description" title="Description" placeholder="What the task does" />
      <Form.TextArea id="run" title="Run" placeholder="npm run build" info="One command per line." />
      <Form.TagPicker id="depends" title="Depends" info="Tasks that run before this one.">
        {existing.map((t) => (
          <Form.TagPicker.Item key={t.name} title={t.name} value={t.name} />
        ))}
      </Form.TagPicker>
      <Form.Checkbox id="hide" label="Hide from Task Lists" defaultValue={false} />
    </Form>
  );
}

export default function Command() {
  return <CreateTaskForm />;
}
