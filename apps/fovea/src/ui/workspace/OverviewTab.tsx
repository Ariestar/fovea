import { effect, Scroll, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Glyph, Press, hint } from "../atoms";
import type { FoveaStore } from "../../store";
import { RunDiffView } from "../conversation/RunBlock";

/** Evidence for the current workspace: changed files and pull-request checks only. */
export function OverviewTab(props: { store: FoveaStore }) {
  const store = props.store;
  const git = store.workbench.gitStatus;
  const pr = store.workbench.gitPrStatus;
  const evidenceRun = () => {
    const id = store.evidenceRunId();
    return id ? store.persistedRunsFor().find((run) => run.id === id) ?? null : null;
  };
  const lastTool = () => evidenceRun()?.tools.filter((tool) => tool.details?.trim()).at(-1);
  const openGit = () => {
    store.rightTab.set("git");
    void store.workbench.loadGitDiff(null);
  };
  effect(() => {
    const scope = store.terminalScopeKey();
    store.agent()?.id;
    if (!scope) return;
    untracked(() => {
      if (store.connection() === "online" && !pr()) void store.workbench.loadGitPrStatus();
    });
  });
  return (
    <Scroll testID="workspace-overview" class="flex-1 min-h-0" contentClass="items-center">
      <View class="w-full max-w-[820px] gap-6 p-4">
        <If when={store.workbench.workspaceError()}>
          <Text testID="workspace-evidence-error" class="text-(--size-label) text-danger">
            {store.workbench.workspaceError() ?? ""}
          </Text>
        </If>
        <If when={evidenceRun() && (lastTool() || store.runDiffReady()[evidenceRun()!.id])}>
          <View testID="overview-run-evidence" class="gap-1.5">
            <Text class="text-(--size-label) font-medium text-ink">{t("overview.runEvidence")}</Text>
            <If when={lastTool()}>{(tool) => (
              <View class="gap-1">
                <Text class="text-(--size-label) text-ink" style={{numberOfLines: 2}}>{tool().title}</Text>
                <Text class="font-mono text-(--size-label) text-muted-foreground" style={{numberOfLines: 8}}>{tool().details}</Text>
              </View>
            )}</If>
            <RunDiffView store={store} runId={() => evidenceRun()!.id} testIDPrefix="overview-run-diff" height={180} />
          </View>
        </If>
        <If when={git()?.isGit}>
          <View class="gap-1">
            <Press row testID="overview-changes" label={t("overview.changes")} onPress={openGit} class="min-h-8 px-0 gap-2">
              <Glyph mark="⑂" />
              <Text class="flex-1 text-(--size-label) font-medium text-ink">{t("overview.changes")}</Text>
              <Text class="text-(--size-label) text-muted-foreground tabular-nums">{git()!.files.length}</Text>
              <Glyph mark="›" />
            </Press>
            <If when={!git()!.files.length}>
              <Text class="pl-6 text-(--size-label) text-muted-foreground">{t("overview.clean")}</Text>
            </If>
            <Each of={git()!.files.slice(0, 8)} key={(file) => file.path}>
              {(file) => (
                <Press row testID={`overview-file-${file().path}`} tooltip={hint(file().path)}
                  label={t("workspace.viewDiff", { path: file().path })}
                  onPress={() => {
                    store.rightTab.set("git");
                    void store.workbench.loadGitDiff(file().path);
                  }} class="min-h-8 px-0 gap-2">
                  <Text class="w-4 font-mono text-(--size-caption) text-subtle">{file().status}</Text>
                  <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                    {file().path}
                  </Text>
                </Press>
              )}
            </Each>
          </View>
        </If>
        <If when={pr()?.available}>
          <View class="gap-1">
            <Press row testID="overview-checks" label={t("overview.checks")} onPress={() => store.prDetailOpen.set(true)}
              class="flex-col items-stretch gap-2 px-0 py-1">
              <View class="flex-row items-center gap-2">
                <Glyph mark="pull" />
                <Text class="flex-1 min-w-0 text-(--size-label) font-medium text-ink">{t("overview.checks")}</Text>
                <If when={pr()!.mergeState}>
                  <Badge text={pr()!.mergeState.toUpperCase()} tone={pr()!.mergeState === "clean" ? "ok" : "warn"} />
                </If>
                <Glyph mark="›" />
              </View>
              <If when={pr()!.title}>
                <Text class="pl-6 text-(--size-label) leading-[1.5] text-ink" style={{ numberOfLines: 2 }}>
                  {pr()!.title}
                </Text>
              </If>
              <Text class="pl-6 text-(--size-caption) leading-[1.5] tabular-nums text-muted-foreground">
                {pr()!.checks.total ? t("workspace.prChecks", pr()!.checks) : t("pullRequest.noChecks")}
              </Text>
            </Press>
          </View>
        </If>
        <If when={!git()?.isGit && !pr()?.available && !store.workbench.workspaceError()}>
          <View testID="workspace-evidence-empty" class="min-h-40 items-center justify-center">
            <Text class="text-center text-(--size-label) text-muted-foreground">{t("overview.noEvidence")}</Text>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
