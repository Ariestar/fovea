import { computed, effect, signal, Text, View, wakeCount } from "nsh";
import { t } from "nsh/i18n";
import { Glyph, Press } from "../atoms";
import { animateLayout, transitionStyle } from "../motion";
import { attentionModel, attentionPageSize, runOutcomeInputs, type AttentionEntry } from "../../attention/model";
import { historyBucketKey } from "../../attention/history";
import { formatClock } from "../../model";
import type { FoveaStore } from "../../store";

const deferWindowMs = 15 * 60_000;


function safeTestId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function isPrimaryPermission(kind: string, optionId: string): boolean {
  return kind.toLowerCase().includes("allow_once") || optionId.toLowerCase() === "allow_once";
}

/**
 * Left-side attention triage. Only real decisions and unread results appear;
 * machine progress stays in the transcript and never competes for attention.
 */
export function AttentionQueue(props: {
  store: FoveaStore;
  onOpenInstruction: (instructionId: string) => void;
  onFocusPermission?: () => void;
  onNavigate?: () => void;
}) {
  const store = props.store;
  const expanded = signal(false);
  const now = signal(Date.now());
  const stableOrder = signal<string[]>([]);
  const openGroups = signal<Record<string, boolean>>({});
  const shownAt = new Map<string, number>();
  effect(() => {
    store.workspaceId();
    expanded.set(false);
    void store.loadAttentionReceipts();
    void store.loadAttentionDeadlines();
  });
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), 30_000);
    return () => clearInterval(timer);
  });
  // Refresh at the two boundaries, not on every attention snapshot.
  let lastWake = wakeCount();
  effect(() => {
    const wake = wakeCount();
    const h = store.horizon();
    const resumed = wake !== lastWake;
    lastWake = wake;
    if (!h) return;
    if (resumed) {
      void store.refreshDaemonQueue(h.workspaceId);
      void store.refreshAttention(h.workspaceId);
    }
    const end = Date.parse(h.returnAt);
    const start = Date.now();
    now.set(start);
    const timers = [...new Set([end - h.reserveSeconds * 1000, end])]
      .filter((time) => time > start && time - start < 2_147_483_000)
      .map((time) => setTimeout(() => {
        now.set(Date.now());
        void store.refreshDaemonQueue(h.workspaceId);
        void store.refreshAttention(h.workspaceId);
      }, time - start + 200));
    return () => timers.forEach(clearTimeout);
  });
  const running = () => Object.values(store.runs()).filter((run) =>
    run.workspaceId === store.workspaceId() && !run.permissions.length && run.status !== "cancelling"
  );
  const paused = () => store.promptQueue.all().filter(({ item }) =>
    item.target.workspaceId === store.workspaceId() && item.paused && item.pausedReason === "horizon-wrap"
  );
  const snapshot = () => store.attention();
  const model = computed(() =>
    attentionModel({
      now: Math.max(now(), Date.now()),
      workspaceId: store.workspaceId() ?? undefined,
      needsHuman: snapshot()?.needsHuman ?? [],
      machine: snapshot()?.machine ?? [],
      permissions: store.pendingPermissions().map((item) => ({
        requestId: item.requestId,
        workspaceId: item.workspaceId,
        conversationId: item.conversationId,
        runId: item.runId,
        agentName: item.agentName,
        conversationTitle: item.conversationTitle,
        title: item.title,
      })),
      settled: snapshot()?.settled ?? [],
      runs: runOutcomeInputs(store),
      deadlines: store.attentionDeadlines(),
      deferred: store.attentionDeferred(),
      read: store.attentionRead(),
      horizon: store.horizon(),
      pausedQueue: paused().length,
      running: running().length + (snapshot()?.machine.filter((item) => item.status === "running").length ?? 0),
      budgetSeconds: store.attentionBudgetSeconds(),
      history: store.attentionHistory(),
      previousOrder: stableOrder(),
    }));
  effect(() => {
    const next = model().order;
    const current = stableOrder();
    if (next.length !== current.length || next.some((key, index) => key !== current[index])) {
      stableOrder.set(next);
    }
  });
  effect(() => {
    const at = Math.max(now(), Date.now());
    for (const entry of model().decisions.flatMap((item) => item.children ?? [item])) {
      if (!shownAt.has(entry.versionKey)) shownAt.set(entry.versionKey, at);
    }
    for (const entry of model().results) {
      if (!shownAt.has(entry.versionKey)) shownAt.set(entry.versionKey, at);
    }
  });
  const horizon = () => store.horizon();
  const horizonClock = () => {
    const current = horizon();
    return current ? formatClock(current.returnAt) : "";
  };
  const wrapClock = () => {
    const current = horizon();
    return current
      ? formatClock(Date.parse(current.returnAt) - current.reserveSeconds * 1000)
      : "";
  };
  const reentryText = () => {
    const summary = model().reentry;
    if (!summary) return "";
    const parts = [summary.completed
      ? t("attention.reentry.completed", { count: summary.completed })
      : t("attention.reentry.empty")];
    if (summary.pendingDecisions) parts.push(t("attention.reentry.decisions", { count: summary.pendingDecisions }));
    if (summary.running) parts.push(t("attention.reentry.running", { count: summary.running }));
    return parts.join(" · ");
  };
  const followUps = computed(() => {
    const ids = new Set(paused().map(({ item }) => item.target.conversationId));
    const active = new Set(model().phase === "returned" ? running().map((run) => run.conversationId) : []);
    return store.conversations().filter((c) => ids.has(c.id) || active.has(c.id)).map((c) => ({
      id: c.id, title: c.title, paused: ids.has(c.id),
    }));
  });
  const selectedIds = () => new Set(model().budget.selectedIds);
  const visibleDecisions = () => model().decisions.filter((entry) => selectedIds().has(entry.id));
  const visibleResults = () => model().results.filter((entry) => selectedIds().has(entry.id));
  const decisions = () => expanded() ? model().decisions : visibleDecisions().slice(0, attentionPageSize);
  const resultPool = () => expanded() ? model().results : visibleResults();
  const resultGroups = () => {
    const pool = resultPool();
    const recent = pool.filter((entry) => entry.recent);
    if (recent.length === 0) return { recent, earlier: pool };
    return { recent, earlier: pool.filter((entry) => !entry.recent) };
  };
  const recentResults = () => resultGroups().recent;
  const earlierResults = () => resultGroups().earlier;
  const shownRecentResults = () => expanded() ? recentResults() : recentResults().slice(0, attentionPageSize);
  const shownEarlierResults = () => expanded() ? earlierResults() : earlierResults().slice(0, attentionPageSize);
  const budgetText = () => {
    const budget = model().budget;
    return budget.selectedIds.length > 0
      ? t("attention.budget", {
          count: budget.selectedIds.length,
          seconds: budget.usedSeconds,
          limit: budget.limitSeconds,
        })
      : null;
  };
  const total = () => model().totalDecisions + model().totalResults;
  const deferred = () => model().deferred;
  const hidden = () =>
    Math.max(0, followUps().length - attentionPageSize) +
    Math.max(0, model().totalDecisions - decisions().length) +
    Math.max(0, model().totalResults - shownRecentResults().length - shownEarlierResults().length);
  const error = () => store.attentionError();
  const recordAction = (entry: AttentionEntry, action: "read" | "open" | "decide" | "defer") => {
    const workspace = store.workspaceId();
    if (!workspace) return;
    const shown = shownAt.get(entry.versionKey);
    const elapsed = shown === undefined ? undefined : Math.max(1, Math.round((Date.now() - shown) / 1000));
    store.recordAttentionAction(historyBucketKey(workspace, entry), action, elapsed);
  };
  const toggleGroup = (id: string) => {
    animateLayout("fast");
    openGroups.update((all) => ({ ...all, [id]: !all[id] }));
  };
  const deferEntry = (entry: AttentionEntry) => {
    if (horizon()) void store.clearHorizon();
    recordAction(entry, "defer");
    store.deferAttention(entry.versionKey, Date.now() + deferWindowMs);
  };
  const defer = (entry: AttentionEntry) => {
    animateLayout("fast");
    if (entry.children && entry.children.length > 1) {
      for (const child of entry.children) deferEntry(child);
    } else {
      deferEntry(entry);
    }
    now.set(Date.now());
  };
  const restoreDeferred = () => {
    const entries = deferred();
    if (entries.length === 0) return;
    if (horizon()) void store.clearHorizon();
    animateLayout("fast");
    for (const entry of entries) {
      store.deferAttention(entry.versionKey, 0);
      store.deferAttention(entry.id, 0);
    }
    now.set(Date.now());
  };
  const openDecision = (entry: AttentionEntry) => {
    recordAction(entry, "open");
    if (entry.sourceKind === "permission" && entry.permission) {
      const target = entry.permission;
      if (target.workspaceId !== store.workspaceId()) return;
      const focus = () => props.onFocusPermission?.();
      if (store.conversationId() !== target.conversationId) {
        void store.selectConversation(target.conversationId).then(() => { if (store.conversationId() === target.conversationId) focus(); });
      } else {
        focus();
      }
      return;
    }
    if (entry.instructionId) props.onOpenInstruction(entry.instructionId);
  };
  const openResult = (entry: AttentionEntry) => {
    const markRead = () => {
      store.markResultsRead(entry.readKeys ?? [entry.versionKey]);
      recordAction(entry, "read");
      if (horizon()) void store.clearHorizon();
    };
    if (entry.sourceKind === "run" && entry.conversationId) {
      const workspace = store.workspaceId();
      const navigate = entry.messageId
        ? store.focusMessageInConversation(entry.conversationId, entry.messageId)
        : store.selectConversation(entry.conversationId);
      void navigate.then(() => {
        if (!workspace || workspace !== store.workspaceId() || store.conversationId() !== entry.conversationId) return;
        if (entry.messageId && !store.currentMessages().some((message) => message.id === entry.messageId)) return;
        markRead();
        props.onNavigate?.();
      });
      return;
    }
    if (entry.instructionId) { props.onOpenInstruction(entry.instructionId); markRead(); }
  };
  const toggleMore = () => {
    animateLayout("fast");
    expanded.set(!expanded());
  };

  return (
    <If when={Boolean(horizon()) || followUps().length > 0 || total() > 0 || deferred().length > 0 || Boolean(error())}>
      <View
        testID="attention-queue"
        class="flex-col gap-2"
        style={transitionStyle("background-color, border-color", "normal")}
      >
      <If when={horizon()}>
        <View class="flex-col gap-0.5 px-2 pt-1">
          <View class="flex-row items-center gap-2">
            <Glyph mark="◷" class="text-subtle" />
            <Text
              testID="attention-horizon-label"
              class="flex-1 text-(--size-caption) font-medium text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              {model().phase === "returned"
                ? t("attention.horizon.returned", { time: horizonClock() })
                : t("attention.horizon.away", { time: horizonClock() })}
            </Text>
            <Press
              testID="attention-horizon-clear"
              variant="ghost"
              size="xs"
              label={t("attention.horizon.clear")}
              onPress={() => void store.clearHorizon()}
            >
              <Text class="text-(--size-caption) text-subtle">{t("attention.horizon.clear")}</Text>
            </Press>
          </View>
          <If when={model().phase === "away"}>
            <Text
              testID="attention-horizon-wrap"
              class="text-(--size-caption) text-subtle"
              style={{ numberOfLines: 1 }}
            >
              {t("attention.horizon.wrap", { time: wrapClock() })}
            </Text>
          </If>
          <If when={horizon()?.intent}>
            <Text testID="attention-intent" class="text-(--size-label) text-ink" style={{ numberOfLines: 2 }}>
              {horizon()?.intent ?? ""}
            </Text>
          </If>
          <If when={model().phase === "returned" && model().reentry}>
            <Text
              testID="attention-reentry"
              class="text-(--size-caption) leading-[1.45] text-muted-foreground"
              style={{ numberOfLines: 2 }}
            >
              {reentryText()}
            </Text>
          </If>
        </View>
      </If>
      <If when={total() > 0 || deferred().length > 0 || followUps().length > 0}>
        <View class="flex-row items-center gap-2 px-2 pt-1">
          <Text class="flex-1 text-(--size-caption) font-semibold text-muted-foreground">
            {t("attention.title")}
          </Text>
          <If when={total() > 0}>
            <Text testID="attention-total" class="text-(--size-caption) tabular-nums text-subtle">
              {String(total())}
            </Text>
          </If>
        </View>
        <If when={budgetText()}>
          <Text testID="attention-budget" class="px-2 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
            {budgetText() ?? ""}
          </Text>
        </If>

        <If when={decisions().length > 0}>
          <View testID="attention-needs" class="flex-col gap-0.5">
            <View class="flex-row items-center gap-2 px-2 pb-0.5">
              <Text class="flex-1 text-(--size-caption) font-semibold text-warn">{t("attention.judgment")}</Text>
              <Text testID="attention-count" class="text-(--size-caption) tabular-nums font-medium text-warn">
                {String(model().totalDecisions)}
              </Text>
            </View>
            <Each of={decisions()} key={(entry) => `${entry.id}:${entry.versionKey}`}>
              {(entry) => (
                <View class="flex-col">
                  <AttentionRow
                    store={store}
                    entry={entry}
                    grouped={(entry().children?.length ?? 0) > 1}
                    groupOpen={openGroups()[entry().id] === true}
                    onOpen={() => entry().children && entry().children!.length > 1
                      ? toggleGroup(entry().id)
                      : openDecision(entry())}
                    onLater={() => defer(entry())}
                    onDecide={() => recordAction(entry(), "decide")}
                  />
                  <If when={openGroups()[entry().id] === true && (entry().children?.length ?? 0) > 1}>
                    <View class="ml-3 pl-2 border-l border-rule-soft">
                      <Each of={entry().children ?? []} key={(child) => `${child.id}:${child.versionKey}`}>
                        {(child) => (
                          <AttentionRow
                            store={store}
                            entry={child}
                            onOpen={() => openDecision(child())}
                            onLater={() => defer(child())}
                            onDecide={() => recordAction(child(), "decide")}
                          />
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={followUps().length > 0}>
          <View class="flex-col gap-0.5">
            <Each of={expanded() ? followUps() : followUps().slice(0, attentionPageSize)} key={(item) => item.id}>
              {(item) => (
                <Press row variant="ghost" size="sm" testID={`attention-follow-${item().id}`}
                  label={t(item().paused ? "attention.openPaused" : "attention.openRunning", { title: item().title })}
                  onPress={() => void store.selectConversation(item().id).then(() => props.onNavigate?.())}
                  class="px-2 gap-2 justify-start">
                  <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{item().title}</Text>
                  <Text class="text-(--size-caption) text-muted-foreground">{t(item().paused ? "attention.paused" : "attention.running")}</Text>
                </Press>
              )}
            </Each>
          </View>
        </If>
        <If when={shownRecentResults().length > 0}>
          <View testID="attention-away" class="flex-col gap-0.5">
            <View class="flex-row items-center gap-2 px-2 pb-0.5">
              <Text testID="attention-away-label" class="flex-1 text-(--size-caption) font-semibold text-ink">
                {t("attention.awayResults")}
              </Text>
              <Text testID="attention-away-count" class="text-(--size-caption) tabular-nums text-subtle">
                {String(recentResults().length)}
              </Text>
            </View>
            <Each of={shownRecentResults()} key={(entry) => `${entry.id}:${entry.versionKey}`}>
              {(entry) => (
                <AttentionRow
                  store={store}
                  entry={entry}
                  onOpen={() => openResult(entry())}
                  onLater={() => defer(entry())}
                />
              )}
            </Each>
          </View>
        </If>
        <If when={shownEarlierResults().length > 0}>
          <View testID="attention-ready" class="flex-col gap-0.5">
            <View class="flex-row items-center gap-2 px-2 pb-0.5">
              <Text testID="attention-ready-label" class="flex-1 text-(--size-caption) font-semibold text-ink">
                {recentResults().length > 0 ? t("attention.earlier") : t("attention.digest")}
              </Text>
              <Text testID="attention-ready-count" class="text-(--size-caption) tabular-nums text-subtle">
                {String(earlierResults().length)}
              </Text>
            </View>
            <Each of={shownEarlierResults()} key={(entry) => `${entry.id}:${entry.versionKey}`}>
              {(entry) => (
                <AttentionRow
                  store={store}
                  entry={entry}
                  onOpen={() => openResult(entry())}
                  onLater={() => defer(entry())}
                />
              )}
            </Each>
          </View>
        </If>

        <If when={deferred().length > 0}>
          <Press
            row
            testID="attention-deferred"
            label={t("attention.restoreDeferred", { count: deferred().length })}
            onPress={restoreDeferred}
            class="h-8 px-2 gap-2 justify-start rounded-(--radius-control)"
            style={transitionStyle("background-color", "fast")}
          >
            <Glyph mark="◷" class="text-subtle" />
            <Text class="flex-1 text-(--size-caption) text-muted-foreground">
              {t("attention.snoozed", { count: deferred().length })}
            </Text>
            <Text class="text-(--size-caption) text-subtle">{t("attention.restore")}</Text>
          </Press>
        </If>

        <If when={hidden() > 0 || expanded()}>
          <Press
            testID="attention-toggle-more"
            variant="ghost"
            size="xs"
            label={expanded() ? t("attention.less") : t("attention.more", { count: hidden() })}
            onPress={toggleMore}
            class="self-start px-2"
          >
            <Text class="text-(--size-caption) text-muted-foreground">
              {expanded() ? t("attention.less") : t("attention.more", { count: hidden() })}
            </Text>
          </Press>
        </If>

        <If when={error()}>
          <View class="flex-row items-center gap-2 px-2 pb-1">
            <Text testID="attention-error" class="flex-1 text-(--size-caption) text-subtle" style={{ numberOfLines: 2 }}>
              {t("attention.unavailable", { error: error() ?? "" })}
            </Text>
            <Press onPress={() => void store.refreshAttention()} label={t("a11y.retryAttention")} variant="ghost" size="xs">
              <Text class="text-(--size-caption) text-muted-foreground">{t("attention.retry")}</Text>
            </Press>
          </View>
        </If>
      </If>
      <If when={total() === 0 && !followUps().length && deferred().length === 0 && error()}>
        <View class="flex-row items-center gap-2 px-2 py-1">
          <Text testID="attention-error" class="flex-1 text-(--size-caption) text-subtle" style={{ numberOfLines: 2 }}>
            {t("attention.unavailable", { error: error() ?? "" })}
          </Text>
          <Press onPress={() => void store.refreshAttention()} label={t("a11y.retryAttention")} variant="ghost" size="xs">
            <Text class="text-(--size-caption) text-muted-foreground">{t("attention.retry")}</Text>
          </Press>
        </View>
      </If>
      </View>
    </If>
  );
}

function whyText(entry: AttentionEntry): string {
  const priority = entry.priority;
  if (!priority) return "";
  return t(`attention.why.${priority.explanationKey}`, priority.explanationParams);
}

function evidenceText(entry: AttentionEntry): string | null {
  const evidence = entry.evidence;
  if (!evidence) return null;
  if (evidence.state === "verified") {
    return t("attention.evidence.verified", { verified: evidence.verified, total: evidence.total });
  }
  if (evidence.state === "failed") {
    return t("attention.evidence.failed", { failed: evidence.failed, missing: evidence.missing + evidence.stale });
  }
  if (evidence.state === "incomplete") {
    return t("attention.evidence.incomplete", {
      verified: evidence.verified,
      missing: evidence.missing + evidence.stale,
      total: evidence.total,
    });
  }
  return t("attention.evidence.unknown");
}

function AttentionRow(props: {
  store: FoveaStore;
  entry: () => AttentionEntry;
  onOpen: () => void;
  onLater: () => void;
  onDecide?: () => void;
  grouped?: boolean;
  groupOpen?: boolean;
}) {
  const decision = () => props.entry().kind === "decision";
  const context = () => {
    const current = props.entry();
    return current.sourceKind === "permission"
      ? current.permission?.conversationTitle ?? current.context
      : current.context;
  };
  const summary = () => {
    const current = props.entry();
    if (current.sourceKind !== "run" || !current.summary || current.summary === context()) return null;
    return current.summary;
  };
  const rowId = () => props.entry().instructionId ?? safeTestId(props.entry().id);
  return (
    <View
      class="flex-col rounded-(--radius-control) hover:bg-hover/60"
      style={transitionStyle("background-color", "fast")}
    >
      <View class="flex-row items-start gap-0.5">
        <Press
          row
          testID={`attention-item-${props.entry().instructionId ?? props.entry().id}`}
          label={props.entry().title}
          onPress={props.onOpen}
          class="flex-1 min-w-0 items-start gap-2 px-2 py-1.5 justify-start rounded-(--radius-control)"
        >
          <Glyph
            mark={decision() ? "◇" : "✓"}
            class={`mt-0.5 ${decision() ? "text-warn" : "text-muted-foreground"}`}
          />
          <View class="flex-1 min-w-0 flex-col gap-0.5">
            <View class="flex-row items-start gap-1.5">
              <Text
                class={`flex-1 min-w-0 text-(--size-label) leading-[1.45] ${
                  decision() ? "text-ink font-medium" : "text-muted-foreground"
                }`}
                style={{ numberOfLines: 2 }}
              >
                {props.entry().title}
              </Text>
              <If when={(props.entry().count ?? 0) > 1}>
                <Text class="shrink-0 text-(--size-caption) tabular-nums text-subtle">
                  {props.grouped
                    ? `${t("attention.groupCount", { count: props.entry().count ?? 0 })} · ${props.groupOpen ? t("attention.less") : t("attention.groupExpand")}`
                    : t("attention.runCount", { count: props.entry().count ?? 0 })}
                </Text>
              </If>
            </View>
            <If when={context()}>
              <Text
                testID={`attention-reason-${props.entry().instructionId ?? props.entry().id}`}
                class={`text-(--size-caption) ${decision() ? "text-warn" : "text-subtle"}`}
                style={{ numberOfLines: 1 }}
              >
                {context()}
              </Text>
            </If>
            <If when={summary()}>
              <Text
                class="text-(--size-caption) leading-[1.45] text-muted-foreground"
                style={{ numberOfLines: 2 }}
              >
                {summary() ?? ""}
              </Text>
            </If>
            <If when={whyText(props.entry())}>
              <Text
                testID={`attention-why-${rowId()}`}
                class="text-(--size-caption) leading-[1.45] text-subtle"
                style={{ numberOfLines: 1 }}
              >
                {whyText(props.entry())}
              </Text>
            </If>
            <If when={evidenceText(props.entry())}>
              <Text
                testID={`attention-evidence-${rowId()}`}
                class="text-(--size-caption) leading-[1.45] text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {evidenceText(props.entry()) ?? ""}
              </Text>
            </If>
          </View>

        </Press>
        <Press
          variant="ghost"
          size="xs"
          testID={`attention-later-${props.entry().id}`}
          label={t("attention.later")}
          onPress={props.onLater}
          class="shrink-0 mt-0.5 w-6 px-0"
        >
          <Glyph mark="◷" class="text-subtle" />
        </Press>
      </View>
      <If when={props.entry().sourceKind === "permission"}>
        <PermissionActions store={props.store} entry={props.entry} onDecide={props.onDecide} />
      </If>
    </View>
  );
}

function PermissionActions(props: { store: FoveaStore; entry: () => AttentionEntry; onDecide?: () => void }) {
  const target = () => props.entry().permission ?? null;
  const run = () => {
    const permission = target();
    return permission ? props.store.runById(permission.runId) : null;
  };
  const prompt = () => {
    const permission = target();
    if (!permission) return null;
    return run()?.permissions.find((item) => item.requestId === permission.requestId) ?? null;
  };
  const sameWorkspace = () => target()?.workspaceId === props.store.workspaceId();
  const disabled = () => {
    const current = prompt();
    return !current || current.busy || run()?.status === "cancelling";
  };
  const pendingName = () => {
    const current = prompt();
    if (!current || current.pendingOptionId === null) return null;
    return current.options.find((option) => option.optionId === current.pendingOptionId)?.name
      ?? current.pendingOptionId;
  };
  const choose = (optionId: string) => {
    const permission = target();
    if (!permission || permission.workspaceId !== props.store.workspaceId()) return;
    props.onDecide?.();
    props.store.decidePermission(permission.requestId, optionId, permission.runId);
  };
  const details = () => prompt()?.details?.trim() ?? "";
  const scopePaths = () => {
    const current = prompt();
    if (!current) return [];
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const location of current.locations ?? []) {
      const value = location.line !== undefined ? `${location.path}:${location.line}` : location.path;
      if (!seen.has(value)) {
        seen.add(value);
        paths.push(value);
      }
    }
    for (const diff of current.diffs ?? []) {
      if (!seen.has(diff.path)) {
        seen.add(diff.path);
        paths.push(diff.path);
      }
    }
    return paths;
  };
  const scopeSummary = () => details() || scopePaths()[0] || "";
  return (
    <If when={sameWorkspace() && Boolean(prompt())}>
      <View class="pl-7 pr-2 pb-2 gap-1">
        <If when={details().length > 0 || scopePaths().length > 0}>
          <View
            testID={`attention-permission-scope-${safeTestId(target()?.requestId ?? "")}`}
            class="flex-col gap-1 rounded-(--radius-control) border border-rule-soft bg-surface px-2 py-1.5"
          >
            <Text class="text-(--size-caption) font-medium text-subtle">
              {t("attention.permissionScope")}
            </Text>
            <If when={details().length > 0}>
              <View selectable>
                <Text
                  class="text-(--size-caption) font-mono leading-[1.45] text-ink"
                  style={{ numberOfLines: 3 }}
                >
                  {details()}
                </Text>
              </View>
            </If>
            <Each of={scopePaths()} key={(path) => path}>
              {(path) => (
                <Text
                  class="text-(--size-caption) font-mono text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {path()}
                </Text>
              )}
            </Each>
          </View>
        </If>
        <View class="flex-row flex-wrap gap-1">
          <Each of={prompt()?.options ?? []} key={(option) => option.optionId}>
            {(option) => (
              <Press
                testID={`attention-permission-${safeTestId(target()?.requestId ?? "")}-${safeTestId(option().optionId)}`}
                label={`${t("composer.permissionTitle")} · ${option().name}${scopeSummary() ? ` · ${scopeSummary()}` : ""}`}
                variant={isPrimaryPermission(option().kind, option().optionId) ? "primary" : "outline"}
                size="xs"
                disabled={disabled()}
                onPress={() => choose(option().optionId)}
                class="rounded-(--radius-control)"
              >
                <Text
                  class={`text-(--size-caption) ${
                    isPrimaryPermission(option().kind, option().optionId)
                      ? "text-primary-foreground font-medium"
                      : "text-ink font-medium"
                  }`}
                >
                  {option().name}
                </Text>
              </Press>
            )}
          </Each>
        </View>
        <If when={prompt()?.busy}>
          <Text class="text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {pendingName()
              ? t("composer.permPending", { name: pendingName() ?? "" })
              : t("composer.permCancelWaiting")}
          </Text>
        </If>
        <If when={prompt()?.error}>
          <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 2 }}>
            {t("composer.permUndelivered", { error: prompt()?.error ?? "" })}
          </Text>
        </If>
      </View>
    </If>
  );
}
