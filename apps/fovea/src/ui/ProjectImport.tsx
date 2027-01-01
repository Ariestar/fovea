import { signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Input } from "nsh-ui";
import process from "process";
import type { FoveaStore } from "../store";
import { Press } from "./atoms";

export function ProjectImport(props: { store: FoveaStore; onSelect?: (id: string) => Promise<void> }) {
  const store = props.store;
  const cloning = signal(false);
  const busy = signal(false);
  const url = signal("");
  const error = signal("");
  const open = async (clone: boolean) => {
    const client = store.client;
    if (!client || busy() || store.localDaemon().state !== "online") return;
    error.set("");
    const remote = url().trim();
    const match = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/(?:[\w.-]+\/)+([\w.-]+)$/i.exec(remote);
    const repo = match?.[1]?.replace(/\.git$/i, "");
    if (clone && (!repo || /^\.+$/.test(repo))) {
      error.set(t("project.invalidUrl"));
      return;
    }
    busy.set(true);
    try {
      const parent = await FileDialog.openFolder({ title: t(clone ? "project.destination" : "project.openFolder") });
      if (!parent || client !== store.client) return;
      let path = parent;
      if (clone && repo) {
        const result = await process.run("git", ["clone", "--", remote, repo], { cwd: parent, timeoutMs: 600000 });
        if (result.code !== 0) {
          error.set(t("project.cloneFailed", { message: result.stderr.trim() || String(result.signal ?? result.code) }));
          return;
        }
        path = parent.replace(/[\\/]$/, "") + (parent.includes("\\") ? "\\" : "/") + repo;
      }
      if (client !== store.client) return;
      const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
      const project = store.projects().find((item) => item.path === path) ?? await store.createProject(name, path);
      if (!project || client !== store.client) return;
      cloning.set(false);
      url.set("");
      await props.onSelect?.(project.id);
    } catch (cause) {
      error.set(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy.set(false);
    }
  };
  return (
    <If when={store.localDaemon().state === "online"}>
      <View class="flex-col gap-1 min-w-0">
        <If when={!cloning()}>
          <Press testID="project-open-folder" label={t("project.openFolder")} disabled={busy()} onPress={() => void open(false)}>
            <Text class="text-(--size-label) text-ink">{t("project.openFolder")}</Text>
          </Press>
        </If>
        <If when={cloning()}>
          <Input testID="project-url" autoFocus accessibilityLabel="Git URL" placeholder="https://…/owner/repo.git"
            value={url()} onChange={(event) => url.set(event.value)} onSubmit={() => void open(true)} />
        </If>
        <View class="flex-row items-center gap-1">
          <Press testID="project-clone" disabled={busy()} label={t("project.clone")}
            onPress={() => cloning() ? void open(true) : cloning.set(true)}>
            <Text class="text-(--size-label) text-ink">{t("project.clone")}</Text>
          </Press>
          <If when={cloning()}>
            <Press label={t("common.cancel")} disabled={busy()} onPress={() => { cloning.set(false); error.set(""); }}>
              <Text class="text-(--size-label) text-subtle">{t("common.cancel")}</Text>
            </Press>
          </If>
        </View>
        <If when={error()}><Text accessibilityLiveRegion="assertive" class="text-(--size-caption) text-danger">{error()}</Text></If>
      </View>
    </If>
  );
}
