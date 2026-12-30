import { Scroll, signal, Text, View } from "nsh";
import { DiffView } from "nsh/base";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "nsh-ui";
import { Dot, Glyph, Press } from "../atoms";
import { enterMotion, transitionStyle } from "../motion";
import { MessageBody } from "../MessageBody";
import type { PersistedRun, PlanEntry, Run, ToolCall } from "../../model";
import type { FoveaStore } from "../../store";
import { t } from "nsh/i18n";

function planStatus(status?: string): { mark: string; className: string } {
  const value = (status ?? "").toLowerCase();
  if (value === "completed" || value === "done") return { mark: "✓", className: "text-verified" };
  if (value === "in_progress" || value === "running" || value === "active") {
    return { mark: "●", className: "text-warn" };
  }
  if (value === "failed" || value === "error") return { mark: "✕", className: "text-danger" };
  return { mark: "○", className: "text-subtle" };
}

function PlanCard(props: { plan: () => PlanEntry[] }) {
  return (
    <View
      testID="plan"
      class="my-[6px] flex-col gap-[6px] border-y border-rule-soft py-[10px]"
    >
      <Text class="text-(--size-caption) font-medium text-subtle">{t("run.plan")}</Text>
      <Each of={props.plan()} key="index">
        {(entry) => {
          const status = () => planStatus(entry().status);
          return (
            <View class="flex-row items-start gap-[6px]">
              <Glyph mark={status().mark} class={status().className} />
              <Text class="flex-1 text-(--size-label) leading-[1.5] text-ink">
                {entry().content}
              </Text>
              <If when={entry().priority}>
                <Text class="text-(--size-caption) font-mono text-subtle">
                  {entry().priority ?? ""}
                </Text>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function toolStatus(status?: string): { tone: "idle" | "run" | "error" | "ok"; label: string } {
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

function ToolRow(props: {
  tool: () => ToolCall;
  expanded: () => boolean;
  onToggle: () => void;
}) {
  const details = () => props.tool().details ?? "";
  const hasDetails = () => details().trim().length > 0;
  const open = () => props.expanded() && hasDetails();
  const status = () => toolStatus(props.tool().status);
  return (
    <Accordion
      value={open() ? ["tool"] : []}
      onChange={({ value }) => {
        if (hasDetails() && value.includes("tool") !== open()) props.onToggle();
      }}
    >
      <AccordionItem value="tool" class="border-b-0" disabled={!hasDetails()}>
        <AccordionTrigger
          testID={`tool-${props.tool().callId}`}
          accessibilityLabel={props.tool().title}
          class="min-h-[30px] px-[6px] py-[4px] justify-start gap-[7px]"
          iconClass="hidden"
        >
          <View class="flex-1 min-w-0 flex-row items-center gap-[7px]">
            <Dot tone={status().tone} />
            <Text class="shrink min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
              {props.tool().title}
            </Text>
            <If when={props.tool().kind}>
              <Text class="shrink text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                {props.tool().kind ?? ""}
              </Text>
            </If>
            <If when={status().label}>
              <Text class="shrink text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
                {status().label}
              </Text>
            </If>
            <View class="flex-1" />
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
        </AccordionTrigger>
        <AccordionPanel class="p-0">
          <View class="px-[6px] pb-[6px]">
            <View class="rounded-(--radius-control) border border-rule-soft bg-surface px-[9px] py-[7px]">
              <Scroll class="max-h-[220px]" contentClass="gap-[2px]">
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
  );
}

/** Live run: agent state, plan, folded tools and streamed reply. */
export function RunBlock(props: {
  store: FoveaStore;
  run: () => Run;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (callId: string) => void;
}) {
  const run = () => props.run();
  const thoughtOpen = signal(false);
  const motion = enterMotion("rise", "normal");
  return (
    <View class="flex-col py-[8px]" style={motion.style}>
      <View class="flex-row items-center gap-[8px] mb-[8px]">
        <Dot tone="run" />
        <Text class="text-(--size-caption) font-medium text-muted-foreground">{run().agentName}</Text>
        <Text class="text-(--size-caption) text-subtle">
          {run().status === "cancelling" ? t("conversation.cancelling") : t("conversation.agentWriting")}
        </Text>
        <View class="flex-1" />
        <If when={props.store.runDiffReady()[run().id]}>
          <Press
            testID={`run-diff-${run().id}`}
            label={t("workspace.viewDiff", { path: "run" })}
            onPress={() => void props.store.loadRunDiff(run().id)}
            class="h-[24px] px-[8px] border border-rule-soft"
          >
            <Text class="text-(--size-caption) text-muted-foreground">Diff</Text>
          </Press>
        </If>
        <Press
          onPress={() => props.store.cancelRun(run().id)}
          label={t("conversation.cancelReply")}
          class="h-[24px] px-[8px] border border-rule-soft"
        >
          <Text class="text-(--size-caption) text-muted-foreground">{t("common.stop")}</Text>
        </Press>
      </View>
      <If when={props.store.runDiffReady()[run().id] && props.store.runDiffs()[run().id] !== undefined}>
        <View testID={`run-diff-view-${run().id}`} class="mb-[8px] rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden" style={{ height: 180 }}>
          <DiffView
            patch={props.store.runDiffs()[run().id] ?? ""}
            layout={props.store.gitDiffLayout()}
            ignoreWhitespace={props.store.gitIgnoreWhitespace()}
            fontSize={12}
            lineHeight={18}
          />
        </View>
      </If>
      <If when={run().thoughts.length > 0}>
        <View
          testID="run-thoughts"
          class="mb-[8px] rounded-(--radius-control) border border-rule-soft bg-surface px-[8px]"
        >
          <Accordion
            value={thoughtOpen() ? ["thoughts"] : []}
            onChange={({ value }) => thoughtOpen.set(value.includes("thoughts"))}
          >
            <AccordionItem value="thoughts" class="border-b-0">
              <AccordionTrigger
                testID="toggle-thoughts"
                accessibilityLabel={thoughtOpen() ? t("conversation.hideThinking") : t("conversation.showThinking")}
                class="min-h-[30px] flex-row items-center gap-[6px] py-[4px]"
                iconClass="hidden"
              >
                <View class="flex-1 min-w-0 flex-row items-center gap-[6px]">
                  <Glyph mark="✳" />
                  <Text class="flex-1 text-(--size-caption) font-medium text-muted-foreground">
                    {t("conversation.thinking", { count: run().thoughts.length })}
                  </Text>
                  <Glyph
                    mark="›"
                    style={{
                      transform: thoughtOpen() ? "rotate(90deg)" : "rotate(0deg)",
                      ...transitionStyle("transform", "normal", "standard"),
                    }}
                  />
                </View>
              </AccordionTrigger>
              <AccordionPanel class="p-0">
                <View class="pb-[7px]">
                  <Scroll class="max-h-[180px]" contentClass="pr-[4px]">
                    <View selectable>
                      <Text class="text-(--size-caption) leading-[1.6] text-muted-foreground">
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
      <If when={(run().plan?.length ?? 0) > 0}>
        <PlanCard plan={() => run().plan ?? []} />
      </If>
      <If when={run().tools.length > 0}>
        <View testID="tool-calls" class="mb-[8px] flex-col gap-[3px]">
          <Each of={run().tools} key={(tool) => tool.callId}>
            {(tool) => (
              <ToolRow
                tool={tool}
                expanded={() => Boolean(props.expandedTools()[tool().callId])}
                onToggle={() => props.onToggleTool(tool().callId)}
              />
            )}
          </Each>
        </View>
      </If>
      <If
        when={run().text.length > 0}
        else={<Text class="text-(--size-body) leading-[1.7] text-ink">…</Text>}
      >
        <MessageBody text={() => run().text} streaming />
      </If>
    </View>
  );
}


/** Plan and folded tool calls restored from a persisted run (shown above its reply). */
export function PersistedRunMeta(props: { run: () => PersistedRun; store?: FoveaStore }) {
  const expanded = signal<Record<string, boolean>>({});
  const run = () => props.run();
  return (
    <If when={(run().plan?.length ?? 0) > 0 || run().tools.length > 0}>
      <View testID={`persisted-run-meta-${run().id}`} class="mb-[6px] flex-col gap-[3px]">
        <If when={props.store?.runDiffReady()[run().id]}>
          <Press
            testID={`persisted-run-diff-${run().id}`}
            label="Diff"
            onPress={() => void props.store?.loadRunDiff(run().id)}
            class="self-start h-[24px] px-[8px] border border-rule-soft rounded-(--radius-control)"
          >
            <Text class="text-(--size-caption) text-muted-foreground">Diff</Text>
          </Press>
        </If>
        <If when={props.store?.runDiffReady()[run().id] && props.store?.runDiffs()[run().id] !== undefined}>
          <View testID={`persisted-run-diff-view-${run().id}`} class="rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden" style={{ height: 160 }}>
            <DiffView
              patch={props.store?.runDiffs()[run().id] ?? ""}
              layout={props.store?.gitDiffLayout() ?? "unified"}
              ignoreWhitespace={props.store?.gitIgnoreWhitespace() ?? false}
              fontSize={12}
              lineHeight={18}
            />
          </View>
        </If>
        <If when={(run().plan?.length ?? 0) > 0}>
          <PlanCard plan={() => run().plan ?? []} />
        </If>
        <If when={run().tools.length > 0}>
          <View class="flex-col gap-[2px]">
            <Each of={run().tools} key={(tool) => tool.callId}>
              {(tool) => (
                <ToolRow
                  tool={tool}
                  expanded={() => Boolean(expanded()[`${run().id}:${tool().callId}`])}
                  onToggle={() =>
                    expanded.update((all) => ({
                      ...all,
                      [`${run().id}:${tool().callId}`]: !all[`${run().id}:${tool().callId}`],
                    }))
                  }
                />
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

function persistedStatus(status: PersistedRun["status"]): { tone: "idle" | "run" | "error" | "ok"; label: string } {
  if (status === "completed") return { tone: "ok", label: t("status.doneLower") };
  if (status === "cancelled") return { tone: "idle", label: t("status.cancelled") };
  if (status === "interrupted") return { tone: "error", label: t("status.interrupted") };
  if (status === "running") return { tone: "run", label: t("status.runningLower") };
  return { tone: "error", label: t("status.failed") };
}

/** A persisted run without a stored assistant message (failed/cancelled/interrupted). */
export function PersistedRunRow(props: { run: () => PersistedRun; store?: FoveaStore }) {
  const run = () => props.run();
  const status = () => persistedStatus(run().status);
  return (
    <View testID={`persisted-run-${run().id}`} class="flex-col py-[8px]">
      <View class="flex-row items-center gap-[8px] mb-[8px]">
        <Dot tone={status().tone} />
        <Text class="text-(--size-caption) text-muted-foreground">{status().label}</Text>
        <View class="flex-1" />
      </View>
      <PersistedRunMeta run={run} store={props.store} />
      <If when={run().text.length > 0}>
        <MessageBody text={() => run().text} />
      </If>
      <If when={run().error}>
        <Text class="mt-[4px] text-(--size-label) text-danger leading-[1.5]">
          {run().error ?? ""}
        </Text>
      </If>
    </View>
  );
}
