import { effect, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Glyph, Press } from "../atoms";
import type { FoveaStore } from "../../store";
import type { GitChange } from "../../model";

/** The default operations view: what the agents are doing, what changed, and what needs a decision. */
export function OverviewTab(props: {
  store: FoveaStore;
  onOpenInstruction?: (id: string) => void;
}) {
  const store = props.store;
  const run = () => store.runsFor()[0] ?? null;
  const latest = () => store.conversation() ? store.currentMessages().at(-1) : undefined;
  const changes = (): GitChange[] => store.workbench.gitStatus()?.files ?? [];
  const needs = () => store.attention()?.needsHuman ?? [];
  const pr = () => store.workbench.gitPrStatus();
  const openGit = (path?: string) => {
    store.rightTab.set("git");
    void store.workbench.loadGitDiff(path ?? null);
  };
  effect(() => {
    const scope = store.terminalScopeKey();
    store.agent()?.id;
    if (!scope) return;
    untracked(() => {
      if (store.connection() === "online" && !pr()) void store.workbench.loadGitPrStatus();
    });
  });
  const agentName = () => store.agent()?.name ?? t("composer.noAgent");
  const status = () => {
    if (run()?.status === "streaming") return t("status.runningLower");
    if (run()?.status === "cancelling") return t("status.cancelled");
    return t("overview.idle");
  };
  return (
    <View testID="workspace-overview" class="flex-1 min-h-0">
      <View class="flex-col gap-[8px] px-(--space-panel) py-[10px]">
        <View testID="overview-agent" class="flex-col gap-[6px] rounded-(--radius-control) border border-rule-soft bg-card p-[9px]">
          <View class="flex-row items-center gap-[7px]">
            <Glyph mark="agent" />
            <Text class="flex-1 min-w-0 text-(--size-label) font-semibold text-ink" style={{ numberOfLines: 1 }}>{agentName()}</Text>
            <Badge text={status()} tone={run() ? "ok" : "plain"} />
          </View>
          <Text class="text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {store.agent()?.model ?? t("overview.defaultModel")}
          </Text>
          <If when={latest()}>
            <Text class="text-(--size-caption) text-muted-foreground leading-[1.5]" style={{ numberOfLines: 2 }}>
              {latest()?.text ?? ""}
            </Text>
          </If>
          <If when={(run()?.plan?.length ?? 0) > 0}>
            <Text class="text-(--size-caption) font-mono text-subtle">
              {t("overview.plan", { done: run()?.plan?.filter((item) => item.status === "completed").length ?? 0, total: run()?.plan?.length ?? 0 })}
            </Text>
          </If>
          <If when={(run()?.tools?.length ?? 0) > 0}>
            <View class="flex-row flex-wrap items-center gap-[3px]">
              <Each of={run()?.tools.slice(-3) ?? []} key={(tool) => tool.callId}>
                {(tool) => <Badge text={tool().title} />}
              </Each>
            </View>
          </If>
          <View class="flex-row items-center gap-[4px] pt-[2px]">
            <Press testID="overview-terminal" row label={t("overview.openTerminal")} onPress={() => store.rightTab.set("terminal")} class="h-[26px] px-[7px]">
              <Glyph mark=">_" /><Text class="text-(--size-caption) text-ink">{t("overview.terminal")}</Text>
            </Press>
            <Press testID="overview-focus" row label={t("overview.focusAgent")} onPress={() => store.rightTab.set("files")} class="h-[26px] px-[7px]">
              <Glyph mark="folder" /><Text class="text-(--size-caption) text-muted-foreground">{t("overview.files")}</Text>
            </Press>
          </View>
        </View>

        <Press testID="overview-attention" row disabled={needs().length === 0} onPress={() => {
          const first = needs()[0];
          if (first) props.onOpenInstruction?.(first.id);
        }} class="flex-col items-start gap-[4px] rounded-(--radius-control) border border-rule-soft bg-card p-[9px]">
          <View class="flex-row items-center gap-[7px] w-full">
            <Glyph mark="◇" />
            <Text class="flex-1 text-(--size-caption) font-medium text-ink">{t("overview.attention")}</Text>
            <Badge text={String(needs().length)} tone={needs().length ? "warn" : "plain"} />
          </View>
          <Text class="text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 2 }}>
            {needs()[0]?.title ?? t("overview.clear")}
          </Text>
        </Press>

        <Press testID="overview-changes" row onPress={() => openGit()} class="flex-col items-start gap-[4px] rounded-(--radius-control) border border-rule-soft bg-card p-[9px]">
          <View class="flex-row items-center gap-[7px] w-full">
            <Glyph mark="⑃" />
            <Text class="flex-1 text-(--size-caption) font-medium text-ink">{t("overview.changes")}</Text>
            <Badge text={String(changes().length)} tone={changes().length ? "warn" : "plain"} />
          </View>
          <If when={changes().length > 0} else={<Text class="text-(--size-caption) text-subtle">{t("overview.clean")}</Text>}>
            <Each of={changes().slice(0, 4)} key={(change) => change.path}>
              {(change) => (
                <View class="flex-row items-center gap-[7px] w-full">
                  <Text class="w-[16px] shrink-0 text-(--size-caption) font-mono text-muted-foreground">{change().status}</Text>
                  <Text class="flex-1 min-w-0 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>{change().path}</Text>
                </View>
              )}
            </Each>
          </If>
        </Press>

        <Press testID="overview-checks" row disabled={!pr()?.available} onPress={() => { if (pr()?.available) store.prDetailOpen.set(true); else openGit(); }} class="flex-col items-start gap-[4px] rounded-(--radius-control) border border-rule-soft bg-card p-[9px]">
          <View class="flex-row items-center gap-[7px] w-full">
            <Glyph mark="pull" />
            <Text class="flex-1 text-(--size-caption) font-medium text-ink">{t("overview.checks")}</Text>
            <If when={pr()?.available}><Badge text={(pr()?.mergeState ?? "unknown").toUpperCase()} tone={pr()?.mergeState === "clean" ? "ok" : "warn"} /></If>
          </View>
          <Text class="text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 2 }}>
            {pr()?.available
              ? t("workspace.prChecks", {
                  successful: pr()?.checks.successful ?? 0,
                  total: pr()?.checks.total ?? 0,
                  pending: pr()?.checks.pending ?? 0,
                  failing: pr()?.checks.failing ?? 0,
                })
              : t("overview.noPr")}
          </Text>
        </Press>
      </View>
    </View>
  );
}
