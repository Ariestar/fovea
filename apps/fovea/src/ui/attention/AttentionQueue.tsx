import { computed, effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Glyph, Press } from "../atoms";
import { animateLayout, transitionStyle } from "../motion";
import { attentionModel, attentionPageSize, runOutcomeInputs, type AttentionEntry } from "./selection";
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
  const snapshot = () => store.attention();
  const model = computed(() =>
    attentionModel({
      now: now(),
      needsHuman: snapshot()?.needsHuman ?? [],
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
    }));
  const decisions = () => {
    const all = model().decisions;
    return expanded() ? all : all.slice(0, attentionPageSize);
  };
  const results = () => {
    const all = model().results;
    return expanded() ? all : all.slice(0, attentionPageSize);
  };
  const total = () => model().totalDecisions + model().totalResults;
  const deferred = () => model().deferred;
  const hidden = () =>
    Math.max(0, model().totalDecisions - attentionPageSize) +
    Math.max(0, model().totalResults - attentionPageSize);
  const error = () => store.attentionError();
  const defer = (entry: AttentionEntry) => {
    animateLayout("fast");
    store.deferAttention(entry.versionKey, Date.now() + deferWindowMs);
    now.set(Date.now());
  };
  const restoreDeferred = () => {
    const entries = deferred();
    if (entries.length === 0) return;
    animateLayout("fast");
    for (const entry of entries) {
      store.deferAttention(entry.versionKey, 0);
      store.deferAttention(entry.id, 0);
    }
    now.set(Date.now());
  };
  const openDecision = (entry: AttentionEntry) => {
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
    const markRead = () => store.markResultsRead(entry.readKeys ?? [entry.versionKey]);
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
    <If when={total() > 0 || deferred().length > 0 || Boolean(error())}>
      <View
        testID="attention-queue"
        class="flex-col gap-2"
        style={transitionStyle("background-color, border-color", "normal")}
      >
      <If when={total() > 0 || deferred().length > 0}>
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

        <If when={model().decisions.length > 0}>
          <View testID="attention-needs" class="flex-col gap-0.5">
            <View class="flex-row items-center gap-2 px-2 pb-0.5">
              <Text class="flex-1 text-(--size-caption) font-semibold text-warn">{t("attention.judgment")}</Text>
              <Text testID="attention-count" class="text-(--size-caption) tabular-nums font-medium text-warn">
                {String(model().totalDecisions)}
              </Text>
            </View>
            <Each of={decisions()} key={(entry) => `${entry.id}:${entry.versionKey}`}>
              {(entry) => (
                <AttentionRow
                  store={store}
                  entry={entry}
                  onOpen={() => openDecision(entry())}
                  onLater={() => defer(entry())}
                />
              )}
            </Each>
          </View>
        </If>

        <If when={model().results.length > 0}>
          <View testID="attention-ready" class="flex-col gap-0.5">
            <View class="flex-row items-center gap-2 px-2 pb-0.5">
              <Text class="flex-1 text-(--size-caption) font-semibold text-ink">{t("attention.digest")}</Text>
              <Text testID="attention-ready-count" class="text-(--size-caption) tabular-nums text-subtle">
                {String(model().totalResults)}
              </Text>
            </View>
            <Each of={results()} key={(entry) => `${entry.id}:${entry.versionKey}`}>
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
      <If when={total() === 0 && deferred().length === 0 && error()}>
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

function AttentionRow(props: {
  store: FoveaStore;
  entry: () => AttentionEntry;
  onOpen: () => void;
  onLater: () => void;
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
                  {t("attention.runCount", { count: props.entry().count ?? 0 })}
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
        <PermissionActions store={props.store} entry={props.entry} />
      </If>
    </View>
  );
}

function PermissionActions(props: { store: FoveaStore; entry: () => AttentionEntry }) {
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
