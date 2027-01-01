import { effect, Scroll, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Glyph, Press, hint } from "../atoms";
import type { FoveaStore } from "../../store";
/** The default operations view: what the agents are doing, what changed, and what needs a decision. */
export function OverviewTab(props: {
  store: FoveaStore;
  onOpenInstruction?: (id: string) => void;
}) {
  const store = props.store;
  const run = () => store.runsFor()[0] ?? null;
  const git = store.workbench.gitStatus;
  const needs = () => store.attention()?.needsHuman;
  const pr = store.workbench.gitPrStatus;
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
        <If when={needs()?.length && props.onOpenInstruction}>
          <View testID="overview-attention" class="gap-1 rounded-(--radius-inner) bg-warn-bg p-2">
            <Text role="header" class="px-2 pt-1 text-(--size-caption) font-medium text-warn">{t("overview.attention")}</Text>
            <Each of={needs()!} key={(item) => item.id}>
              {(item) => <Press row testID={`overview-decision-${item().id}`} label={item().title} onPress={() => props.onOpenInstruction!(item().id)} class="px-2 py-2 gap-2">
                <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 2 }}>{item().title}</Text>
                <Glyph mark="›" />
              </Press>}
            </Each>
          </View>
        </If>
        <If when={store.agent() || run()}>
          <View testID="overview-agent" class="gap-1">
            <View class="flex-row items-center gap-2">
              <Glyph mark="agent" />
              <Text role="header" class="flex-1 min-w-0 text-(--size-title) font-semibold text-ink" style={{ numberOfLines: 1 }}>
                {run() ? run()!.agentName : store.agent()!.name}
              </Text>
              <Text class="text-(--size-caption) text-muted-foreground">{run() ? run()!.status === "cancelling" ? t("conversation.cancelling") : t("status.runningLower") : t("overview.idle")}</Text>
            </View>
            <If when={store.effectiveModel() && (!run() || run()?.agentId === store.agent()?.id)}>
              <Text class="pl-6 text-(--size-caption) text-muted-foreground">{store.effectiveModel()}</Text>
            </If>
            <If when={run()?.plan?.length}>
              <Text class="pl-6 text-(--size-label) text-ink">{t("overview.plan", { done: run()!.plan!.filter(item => item.status === "completed").length, total: run()!.plan!.length })}</Text>
            </If>
            <If when={run()?.tools.length}>
              <Each of={run()!.tools.slice(-3)} key={(tool) => tool.callId}>
                {(tool) => <Text class="pl-6 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>{tool().title}</Text>}
              </Each>
            </If>
            <View class="flex-row flex-wrap items-center gap-2 mt-2">
              <Press testID="overview-focus" label={t("overview.focusAgent")} onPress={() => store.rightTab.set("files")} size="sm">
                <Glyph mark="folder" /><Text class="text-(--size-label) text-muted-foreground">{t("overview.files")}</Text>
              </Press>
              <Press testID="overview-terminal" label={t("overview.openTerminal")} onPress={() => store.rightTab.set("terminal")} size="sm">
                <Glyph mark=">_" /><Text class="text-(--size-label) text-muted-foreground">{t("overview.terminal")}</Text>
              </Press>
            </View>
          </View>
        </If>
        <If when={store.workbench.workspaceError()}>
          <Text class="text-(--size-label) text-danger">{store.workbench.workspaceError()}</Text>
        </If>
        <If when={git()?.isGit}>
          <View class="gap-1">
            <Press row testID="overview-changes" label={t("overview.changes")} onPress={openGit} class="min-h-8 px-0 gap-2">
              <Glyph mark="⑂" />
              <Text class="flex-1 text-(--size-label) font-medium text-ink">{t("overview.changes")}</Text>
              <Text class="text-(--size-label) text-muted-foreground tabular-nums">{git()!.files.length}</Text>
              <Glyph mark="›" />
            </Press>
            <If when={!git()!.files.length}><Text class="pl-6 text-(--size-label) text-muted-foreground">{t("overview.clean")}</Text></If>
            <Each of={git()!.files.slice(0, 5)} key={(file) => file.path}>
              {(file) => <Press row testID={`overview-file-${file().path}`} tooltip={hint(file().path)} label={t("workspace.viewDiff", { path: file().path })}
                onPress={() => { store.rightTab.set("git"); void store.workbench.loadGitDiff(file().path); }} class="min-h-8 px-0 gap-2">
                <Text class="w-4 font-mono text-(--size-caption) text-subtle">{file().status}</Text>
                <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{file().path}</Text>
              </Press>}
            </Each>
          </View>
        </If>
        <If when={pr()?.available}>
          <View class="gap-1">
            <Press row testID="overview-checks" label={t("overview.checks")} onPress={() => store.prDetailOpen.set(true)} class="flex-col items-stretch gap-2 px-0 py-1">
              <View class="flex-row items-center gap-2">
                <Glyph mark="pull" />
                <Text class="flex-1 min-w-0 text-(--size-label) font-medium text-ink">{t("overview.checks")}</Text>
                <If when={pr()!.mergeState}><Badge text={pr()!.mergeState.toUpperCase()} tone={pr()!.mergeState === "clean" ? "ok" : "warn"} /></If>
                <Glyph mark="›" />
              </View>
              <If when={pr()!.title}><Text class="pl-6 text-(--size-label) leading-[1.5] text-ink" style={{ numberOfLines: 2 }}>{pr()!.title}</Text></If>
              <Text class="pl-6 text-(--size-caption) leading-[1.5] tabular-nums text-muted-foreground">{pr()!.checks.total ? t("workspace.prChecks", pr()!.checks) : t("pullRequest.noChecks")}</Text>
            </Press>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
