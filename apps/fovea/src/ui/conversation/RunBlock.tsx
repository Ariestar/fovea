import type { JSX } from "nsh";
import { computed, Scroll, signal, Text, View } from "nsh";
import { DiffView } from "nsh/base";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "nsh-ui";
import { Glyph, hint, Press } from "../atoms";
import type { IconName } from "../atoms";
import { enterMotion, transitionStyle } from "../motion";
import { MessageBody } from "../MessageBody";
import type { PersistedRun, PlanEntry, Run, ToolCall } from "../../model";
import type { FoveaStore } from "../../store";
import { t } from "nsh/i18n";
import {
  activityExpanded,
  activityKey,
  runHasFailure,
  runHasPendingPermission,
} from "./rows";

type StatusTone = "idle" | "run" | "error" | "ok";

export function runStatusTone(status: Run["status"] | PersistedRun["status"]): StatusTone {
  if (status === "completed") return "ok";
  if (status === "streaming" || status === "running" || status === "cancelling") return "run";
  if (status === "failed" || status === "interrupted") return "error";
  return "idle";
}

export function planStatus(status?: string): { mark: IconName | null; className: string; tone: StatusTone } {
  const value = (status ?? "").toLowerCase();
  if (value === "completed" || value === "done") return { mark: "✓", className: "text-verified", tone: "ok" };
  if (value === "in_progress" || value === "running" || value === "active") {
    return { mark: "◷", className: "text-warn", tone: "run" };
  }
  if (value === "failed" || value === "error") return { mark: "✕", className: "text-danger", tone: "error" };
  return { mark: null, className: "text-subtle", tone: "idle" };
}

export function PlanCard(props: { plan: () => PlanEntry[] }) {
  return (
    <View
      testID="plan"
      class="flex-col gap-1.5 py-1.5"
    >
      <Each of={props.plan()} key="index">
        {(entry) => {
          const status = () => planStatus(entry().status);
          const tone = () =>
            status().tone === "error"
              ? "text-danger"
              : status().tone === "run"
                ? "text-ink font-medium"
                : "text-muted-foreground";
          return (
            <View class="flex-row items-start gap-1.5" tooltip={entry().priority ? hint(entry().priority!) : undefined}>
              <If when={status().mark} else={<View class="w-4 shrink-0" />}>
                {(mark) => (
                  <Glyph
                    mark={mark()}
                    class={status().className}
                    style={transitionStyle("color", "normal")}
                  />
                )}
              </If>
              <Text class={`flex-1 text-(--size-label) leading-[1.5] ${tone()}`}>
                {entry().content}
              </Text>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

export function toolStatus(status?: string): { tone: "idle" | "run" | "error" | "ok"; label: string } {
  const value = (status ?? "").toLowerCase();
  if (!value) return { tone: "idle", label: "" };
  if (value === "completed" || value === "done" || value === "success") {
    return { tone: "ok", label: t("status.completed") };
  }
  if (value === "failed" || value === "error") return { tone: "error", label: t("status.failed") };
  if (value === "cancelled" || value === "canceled") return { tone: "idle", label: t("status.cancelled") };
  if (value === "pending") return { tone: "run", label: t("status.pending") };
  if (value === "in_progress" || value === "running" || value === "active") {
    return { tone: "run", label: t("status.running") };
  }
  return { tone: "idle", label: status ?? "" };
}

const toolIcons: ReadonlyMap<string, IconName> = new Map<string, IconName>([
  ["commandExecution", ">_"], ["fileChange", "pencil"], ["webSearch", "⌕"],
  ["collabAgentToolCall", "agent"], ["mcpToolCall", "split"], ["dynamicToolCall", "⚙"],
  ["execute", ">_"], ["read", "file"], ["edit", "pencil"], ["delete", "trash"],
  ["move", "forward"], ["search", "⌕"], ["fetch", "▣"], ["think", "✳"], ["switch_mode", "refresh"],
]);

export function ToolRow(props: {
  tool: () => ToolCall;
  tracked?: boolean;
  expanded: () => boolean;
  onToggle: () => void;
}) {
  const details = () => props.tool().details ?? "";
  const hasDetails = () => details().trim().length > 0;
  const open = () => props.expanded() && hasDetails();
  const status = () => toolStatus(props.tool().status);
  const titleTone = () =>
    status().tone === "error"
      ? "text-danger"
      : status().tone === "run"
        ? "text-ink font-medium"
        : status().tone === "ok"
          ? "text-muted-foreground"
          : "text-ink";
  const icon = () => {
    const kind = props.tool().kind;
    return kind ? toolIcons.get(kind) : undefined;
  };
  const label = () => (
    <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
      <If when={icon()}>{(mark) => <Glyph testID={`tool-icon-${props.tool().callId}`} mark={mark()} />}</If>
      <Text class={`shrink min-w-0 text-(--size-label) ${titleTone()}`} style={{ numberOfLines: 1 }}>
        {props.tool().title}
      </Text>
      <If when={props.tool().kind && !icon()}>
        <Text class="shrink text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
          {props.tool().kind ?? ""}
        </Text>
      </If>
      <View class="flex-1" />
      <If when={status().tone === "ok"} else={
        <If when={status().label}>
          <Text class={`shrink-0 text-(--size-caption) ${status().tone === "error" ? "text-danger" : "text-muted-foreground"}`}>
            {status().label}
          </Text>
        </If>
      }>
        <Glyph mark="check" class="text-verified" style={{ width: 14, height: 14 }} />
      </If>
      <If when={hasDetails()}>
        <Glyph
          mark="›"
          style={{
            transform: open() ? "rotate(90deg)" : "rotate(0deg)",
            ...transitionStyle("transform", "normal", "standard"),
          }}
        />
      </If>
    </View>
  );
  return (
    <If when={hasDetails()} else={
      <View testID={`tool-${props.tool().callId}`} class={`flex-row items-center min-h-8 py-1 ${props.tracked ? "" : "px-1.5"}`}>
        {label()}
      </View>
    }>
      <Accordion
        value={open() ? ["tool"] : []}
        onChange={({ value }) => {
          if (hasDetails() && value.includes("tool") !== open()) props.onToggle();
        }}
      >
        <AccordionItem value="tool" class="border-b-0">
          <AccordionTrigger
            testID={`tool-${props.tool().callId}`}
            accessibilityLabel={[props.tool().title, status().label].filter(Boolean).join(" · ")}
            class={`min-h-8 py-1 justify-start gap-2 ${props.tracked ? "px-0" : "px-1.5"}`}
            iconClass="hidden"
          >
            {label()}
          </AccordionTrigger>
          <AccordionPanel class="p-0">
            <View class="px-1.5 pb-1.5">
              <View class="rounded-(--radius-control) border border-rule-soft bg-surface px-2 py-2">
                <Scroll class="max-h-[220px]" contentClass="gap-0.5">
                  <View selectable>
                    <Text class="font-mono text-(--size-caption) leading-[1.55] text-muted-foreground">
                      {details()}
                    </Text>
                  </View>
                </Scroll>
              </View>
            </View>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </If>
  );
}

/** Header and actions for a run, shared by inline and graph-projected summaries. */
export function RunSummary(props: {
  store: FoveaStore;
  run: () => Run | PersistedRun;
  live?: () => boolean;
  agentName?: () => string | undefined;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (id: string, value?: boolean) => void;
}) {
  const run = props.run;
  const live = () => props.live?.() === true;
  const expanded = () => activityExpanded(props.expandedTools(), run().id, live(), run());
  const summary = computed(() => {
    const current = run();
    const tools = current.tools;
    const plan = current.plan ?? [];
    const failed = tools.find((tool) => toolStatus(tool.status).tone === "error");
    const failedStep = plan.find((step) => planStatus(step.status).mark === "✕");
    const active = tools.find((tool) => toolStatus(tool.status).tone === "run");
    const activeStep = plan.find((step) => planStatus(step.status).tone === "run");
    const permission = runHasPendingPermission(current) && "permissions" in current
      ? current.permissions[0]
      : undefined;
    const parts: string[] = [];
    if (current.status === "cancelling") parts.push(t("conversation.cancelling"));
    if (permission) parts.push(t("conversation.awaitingPermission"), permission.title);
    if (failed) parts.push(t("status.failed"), failed.title);
    else if (failedStep) parts.push(t("status.failed"), failedStep.content);
    else if (current.status === "failed" || current.status === "interrupted") {
      parts.push(t("status.failed"));
    }
    if (plan.length) parts.push(t("overview.plan", {
      done: plan.filter((step) => planStatus(step.status).mark === "✓").length, total: plan.length,
    }));
    if (tools.length) parts.push(t("run.calls", { count: tools.length }));
    if (!parts.length && live()) {
      parts.push(
        current.status === "cancelling"
          ? t("conversation.cancelling")
          : t("conversation.agentWriting"),
      );
    } else if (
      live() &&
      current.status !== "cancelling" &&
      !expanded() &&
      !permission &&
      !failed &&
      !failedStep
    ) {
      const step = active?.title ?? activeStep?.content;
      parts.push(step ? t("conversation.currentStep", { step }) : t("conversation.agentWriting"));
    }
    return {
      text: parts.join(" · "),
      error: !!failed || !!failedStep || current.status === "failed" || current.status === "interrupted",
      attention: !!permission,
    };
  });
  const hasSteps = () => !!(run().tools.length || run().plan?.length);
  const agentColor = () => {
    const current = run();
    if (runHasPendingPermission(current)) return "text-warn";
    if (runHasFailure(current)) return "text-danger";
    if (live()) return "text-verified";
    return "text-muted-foreground";
  };
  const actionable = () => props.store.runDiffReady()[run().id] || (live() && props.store.runsFor().length > 1);
  return (
    <If when={hasSteps() || live() || props.store.runDiffReady()[run().id] || runHasFailure(run())}>
      <View class="flex-row items-center gap-1 min-h-7">
        <If when={hasSteps()} else={
          <If when={live() || summary().text.length > 0}>
            <Text class={`flex-1 text-(--size-label) leading-[1.45] ${
              summary().error ? "text-danger" : summary().attention ? "text-warn" : "text-muted-foreground"
            }`}>
              {summary().text}
            </Text>
          </If>
        }>
          <Press testID={`run-activity-${run().id}`}
            label={[props.agentName?.(), summary().text].filter(Boolean).join(" · ")}
            expanded={expanded()} disclosure row
            onPress={() => props.onToggleTool(activityKey(run().id), !expanded())}
            class="group flex-1 min-w-0 min-h-7 p-0 gap-1.5 justify-start">
            <View testID={`run-agent-control-${run().id}`} class="relative w-4 h-4 shrink-0">
              <Glyph testID={`run-agent-icon-${run().id}`} mark="agent"
                class={`absolute inset-0 group-hover:opacity-0 group-focus-visible:opacity-0 ${agentColor()}`}
                style={transitionStyle("color, opacity", "fast")} />
              <Glyph testID={`run-agent-fold-${run().id}`} mark="›"
                class="absolute inset-0 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                style={{ transform: expanded() ? "rotate(90deg)" : "rotate(0deg)", ...transitionStyle("opacity, transform", "fast") }} />
            </View>
            <Text class={`shrink min-w-0 text-(--size-label) leading-[1.45] tabular-nums ${
              summary().error ? "text-danger" : summary().attention ? "text-warn" : "text-muted-foreground"
            }`}
              style={{ numberOfLines: 2 }}>{summary().text}</Text>
          </Press>
        </If>
        <If when={actionable()}>
          <View class="ml-auto shrink-0 flex-row items-center gap-1">
            <If when={props.store.runDiffReady()[run().id]}>
              <Press testID={`${live() ? "run" : "persisted-run"}-diff-${run().id}`}
                label={t("workspace.viewDiff", { path: "run" })}
                onPress={() => void props.store.loadRunDiff(run().id)}
                size="xs" class="h-6 px-1.5">
                <Text class="text-(--size-caption) text-muted-foreground">Diff</Text>
              </Press>
            </If>
            <If when={live() && props.store.runsFor().length > 1}>
              <Press onPress={() => props.store.cancelRun(run().id)} label={t("conversation.cancelReply")}
                size="xs" class="h-6 px-1.5">
                <Glyph mark="×" />
                <Text class="text-(--size-caption) text-muted-foreground">{t("common.stop")}</Text>
              </Press>
            </If>
          </View>
        </If>
      </View>
    </If>
  );
}

export function RunDiffView(props: { store: FoveaStore; runId: () => string; testIDPrefix: string; height: number; class?: string }) {
  return (
    <If when={props.store.runDiffReady()[props.runId()] && props.store.runDiffs()[props.runId()] !== undefined}>
      <View testID={`${props.testIDPrefix}-${props.runId()}`}
        class={`rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden ${props.class ?? ""}`}
        style={{ height: props.height }}>
        <DiffView
          patch={props.store.runDiffs()[props.runId()]!}
          layout={props.store.gitDiffLayout()}
          ignoreWhitespace={props.store.gitIgnoreWhitespace()}
          fontSize={12}
          lineHeight={18}
        />
      </View>
    </If>
  );
}

export function RunBlock(props: {
  store: FoveaStore;
  run: () => Run;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (callId: string, value?: boolean) => void;
  answerOnly?: () => boolean;
}) {
  const run = () => props.run();
  const thoughtOpen = signal(false);
  const motion = enterMotion("rise", "normal");
  return (
    <View class="flex-col pt-1 pb-6" style={motion.style}>
      <If when={!props.answerOnly?.()}>
        <RunSummary store={props.store} run={run} live={() => true} agentName={() => run().agentName}
          expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
      </If>
      <RunDiffView store={props.store} runId={() => run().id} testIDPrefix="run-diff-view" height={180} class="mb-2" />
      <If when={run().thoughts.length > 0}>
        <View testID="run-thoughts" class="mb-1">
          <Accordion value={thoughtOpen() ? ["thoughts"] : []}
            onChange={({ value }) => thoughtOpen.set(value.includes("thoughts"))}>
            <AccordionItem value="thoughts" class="border-b-0">
              <AccordionTrigger testID="toggle-thoughts"
                accessibilityLabel={thoughtOpen() ? t("conversation.hideThinking") : t("conversation.showThinking")}
                class="min-h-[30px] flex-row items-center gap-1.5 py-1" iconClass="hidden">
                <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                  <Glyph mark="✳" />
                  <Text class="flex-1 text-(--size-caption) font-medium text-muted-foreground">
                    {t("conversation.thinking", { count: run().thoughts.length })}
                  </Text>
                  <Glyph mark="›" style={{
                    transform: thoughtOpen() ? "rotate(90deg)" : "rotate(0deg)",
                    ...transitionStyle("transform", "normal", "standard"),
                  }} />
                </View>
              </AccordionTrigger>
              <AccordionPanel class="p-0">
                <View class="pb-2">
                  <Scroll class="max-h-[180px]" contentClass="pr-1">
                    <View selectable>
                      <Text class="text-(--size-label) leading-[1.6] text-muted-foreground">
                        {run().thoughts}
                      </Text>
                    </View>
                  </Scroll>
                </View>
              </AccordionPanel>
            </AccordionItem>
          </Accordion>
        </View>
      </If>
      <If when={run().text.length > 0}>
        <MessageBody text={() => run().text} streaming />
      </If>
    </View>
  );
}

/** Plan and folded tool calls restored from a persisted run (shown above its reply while collapsed). */
export function PersistedRunMeta(props: {
  run: () => PersistedRun;
  store: FoveaStore;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (id: string, value?: boolean) => void;
  showError?: () => boolean;
}) {
  const run = () => props.run();
  const hasMeta = () =>
    props.store.runDiffReady()[run().id] ||
    (run().plan?.length ?? 0) > 0 ||
    run().tools.length > 0 ||
    !!run().error ||
    run().status === "failed" ||
    run().status === "interrupted";
  return (
    <If when={hasMeta()}>
      <View testID={`persisted-run-meta-${run().id}`} class="mb-2 flex-col gap-1.5">
        <RunDiffView store={props.store} runId={() => run().id} testIDPrefix="persisted-run-diff-view" height={160} />
        <RunSummary store={props.store} run={run} agentName={() => props.store.agents().find((agent) => agent.id === run().agentId)?.name}
          expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
        <If when={props.showError?.() !== false && !!run().error}>
          <Text
            testID={`persisted-run-error-${run().id}`}
            class="text-(--size-label) leading-[1.5] text-danger"
          >
            {run().error ?? ""}
          </Text>
        </If>
      </View>
    </If>
  );
}

export function persistedStatus(status: PersistedRun["status"]): { tone: "idle" | "run" | "error" | "ok"; label: string } {
  if (status === "completed") return { tone: "ok", label: t("status.doneLower") };
  if (status === "cancelled") return { tone: "idle", label: t("status.cancelled") };
  if (status === "interrupted") return { tone: "error", label: t("status.interrupted") };
  if (status === "running") return { tone: "run", label: t("status.runningLower") };
  return { tone: "error", label: t("status.failed") };
}

/** A persisted run without a stored assistant message (failed/cancelled/interrupted). */
export function PersistedRunRow(props: {
  run: () => PersistedRun;
  store: FoveaStore;
  showMeta?: () => boolean;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (id: string, value?: boolean) => void;
}) {
  const run = () => props.run();
  const status = () => persistedStatus(run().status);
  return (
    <View testID={`persisted-run-${run().id}`} class="flex-col pt-1 pb-4">
      <View class="flex-row items-center gap-2 mb-2">
        <Text class="text-(--size-caption) text-muted-foreground">{status().label}</Text>
        <View class="flex-1" />
      </View>
      <If when={props.showMeta?.() !== false}>
        <PersistedRunMeta run={run} store={props.store} expandedTools={props.expandedTools}
          onToggleTool={props.onToggleTool} showError={() => false} />
      </If>
      <If when={run().text.length > 0}>
        <MessageBody text={() => run().text} />
      </If>
      <If when={run().error}>
        <Text class="mt-1 text-(--size-label) text-danger leading-[1.5]">
          {run().error ?? ""}
        </Text>
      </If>
    </View>
  );
}
