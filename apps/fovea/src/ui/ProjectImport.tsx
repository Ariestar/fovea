import { signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Input } from "nsh-ui";
import process from "process";
import type { FoveaStore } from "../store";
import { Glyph, Press } from "./atoms";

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
      <View testID="project-import" class="flex-col gap-2 min-w-0">
        <View class="flex-row flex-wrap items-center gap-1 min-w-0">
          <Press
            testID="project-open-folder"
            label={t("project.openFolder")}
            disabled={busy()}
            onPress={() => void open(false)}
            class="min-h-8 shrink-0 gap-1.5 px-2 rounded-(--radius-control)"
          >
            <Glyph mark="folder" class="text-muted-foreground" />
            <Text class="text-(--size-label) text-ink">{t("project.openFolder")}</Text>
          </Press>
          <Press
            testID="project-clone"
            disabled={busy()}
            label={cloning() ? t("project.cloneSubmit") : t("project.clone")}
            onPress={() => cloning() ? void open(true) : cloning.set(true)}
            class="min-h-8 shrink-0 gap-1.5 px-2 rounded-(--radius-control)"
          >
            <Glyph mark="＋" class="text-muted-foreground" />
            <Text class="text-(--size-label) text-ink">
              {cloning() ? t("project.cloneSubmit") : t("project.clone")}
            </Text>
          </Press>
          <If when={cloning()}>
            <Press
              label={t("common.cancel")}
              disabled={busy()}
              onPress={() => {
                cloning.set(false);
                error.set("");
              }}
              class="min-h-8 shrink-0 px-2 rounded-(--radius-control)"
            >
              <Text class="text-(--size-label) text-subtle">{t("common.cancel")}</Text>
            </Press>
          </If>
        </View>
        <If when={cloning()}>
          <View class="flex-row items-center gap-2 rounded-(--radius-control) border border-rule-soft bg-surface p-1.5 min-w-0">
            <Input
              testID="project-url"
              autoFocus
              accessibilityLabel="Git URL"
              placeholder="https://…/owner/repo.git"
              value={url()}
              onChange={(event) => url.set(event.value)}
              onSubmit={() => void open(true)}
              autoCapitalize="none"
              autoCorrect={false}
              size="sm"
              class="flex-1 min-w-0 bg-card"
            />
            <If when={busy()}>
              <Text class="shrink-0 text-(--size-caption) text-subtle">{t("project.working")}</Text>
            </If>
          </View>
        </If>
        <If when={error()}>
          <Text accessibilityLiveRegion="assertive" class="text-(--size-caption) leading-[1.5] text-danger">
            {error()}
          </Text>
        </If>
      </View>
    </If>
  );
}
