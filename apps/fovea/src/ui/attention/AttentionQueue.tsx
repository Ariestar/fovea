import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Glyph, Press } from "../atoms";
import { transitionStyle } from "../motion";
import { attentionModel, attentionPageSize, type AttentionEntry } from "./selection";
import type { FoveaStore } from "../../store";

/**
 * Left-side attention triage. Only real decisions and unread results appear;
 * machine progress stays in the transcript and never competes for attention.
 */
export function AttentionQueue(props: {
  store: FoveaStore;
  onOpenInstruction: (instructionId: string) => void;
  onFocusPermission?: () => void;
}) {
  const store = props.store;
  const expanded = signal(false);
  const now = signal(Date.now());
  effect(() => {
    store.homeId();
    expanded.set(false);
    void store.loadAttentionReceipts();
    void store.loadAttentionDeadlines();
  });
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), 30_000);
    return () => clearInterval(timer);
  });
  const snapshot = () => store.attention();
  const model = () =>
    attentionModel({
      now: now(),
      needsHuman: snapshot()?.needsHuman ?? [],
      permissions: store.pendingPermissions(),
      settled: snapshot()?.settled ?? [],
      deadlines: store.attentionDeadlines(),
      deferred: store.attentionDeferred(),
      read: store.attentionRead(),
    });
  const decisions = () => {
    const all = model().decisions;
    return expanded() ? all : all.slice(0, attentionPageSize);
  };
  const results = () => {
    const all = model().results;
    return expanded() ? all : all.slice(0, attentionPageSize);
  };
  const total = () => model().totalDecisions + model().totalResults;
  const hidden = () =>
    Math.max(0, model().totalDecisions - attentionPageSize) +
    Math.max(0, model().totalResults - attentionPageSize);
  const error = () => store.attentionError();
  const defer = (entry: AttentionEntry) => {
    store.deferAttention(entry.id, Date.now() + 15 * 60_000);
    now.set(Date.now());
  };
  const openDecision = (entry: AttentionEntry) => {
    if (entry.instructionId) {
      props.onOpenInstruction(entry.instructionId);
      return;
    }
    const target = store.pendingPermissions().find((item) => `permission:${item.requestId}` === entry.id);
    if (!target) return;
    if (store.homeId() !== target.homeId) {
      void store.selectHome(target.homeId).then(() => store.selectConversation(target.conversationId));
    } else if (store.conversationId() !== target.conversationId) {
      void store.selectConversation(target.conversationId);
    }
    props.onFocusPermission?.();
  };
  const openResult = (entry: AttentionEntry) => {
    store.markAttentionRead(entry.id);
    if (entry.instructionId) props.onOpenInstruction(entry.instructionId);
  };

  return (
    <View class="flex-col gap-1">
      <If when={total() > 0}>
        <View testID="attention-queue" class="flex-col gap-3">
          <If when={model().decisions.length > 0}>
            <View testID="attention-needs" class="flex-col gap-0.5 px-0.5">
              <View class="flex-row items-center gap-2 px-2 pt-1 pb-1">
                <Text class="flex-1 text-(--size-caption) font-semibold text-warn">{t("attention.judgment")}</Text>
                <Text testID="attention-count" class="text-(--size-caption) tabular-nums font-medium text-warn">
                  {String(model().totalDecisions)}
                </Text>
              </View>
              <Each of={decisions()} key={(entry) => entry.id}>
                {(entry) => (
                  <AttentionRow
                    entry={entry}
                    onOpen={() => openDecision(entry())}
                    onLater={() => defer(entry())}
                  />
                )}
              </Each>
            </View>
          </If>
          <If when={model().results.length > 0}>
            <View testID="attention-ready" class="flex-col gap-0.5 px-0.5">
              <View class="flex-row items-center gap-2 px-2 pt-1 pb-1">
                <Text class="flex-1 text-(--size-caption) font-semibold text-ink">{t("attention.digest")}</Text>
                <Text testID="attention-ready-count" class="text-(--size-caption) tabular-nums text-subtle">
                  {String(model().totalResults)}
                </Text>
              </View>
              <Each of={results()} key={(entry) => entry.id}>
                {(entry) => (
                  <AttentionRow
                    entry={entry}
                    onOpen={() => openResult(entry())}
                    onLater={() => defer(entry())}
                  />
                )}
              </Each>
            </View>
          </If>
          <If when={hidden() > 0 || expanded()}>
            <Press
              testID="attention-toggle-more"
              variant="ghost"
              size="xs"
              label={expanded() ? t("attention.less") : t("attention.more", { count: hidden() })}
              onPress={() => expanded.set(!expanded())}
              class="self-start px-2"
            >
              <Text class="text-(--size-caption) text-muted-foreground">
                {expanded() ? t("attention.less") : t("attention.more", { count: hidden() })}
              </Text>
            </Press>
          </If>
          <If when={error()}>
            <View class="flex-row items-center gap-2 px-2">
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
      <If when={total() === 0 && error()}>
        <View class="flex-row items-center gap-2 px-2">
          <Text testID="attention-error" class="flex-1 text-(--size-caption) text-subtle" style={{ numberOfLines: 2 }}>
            {t("attention.unavailable", { error: error() ?? "" })}
          </Text>
          <Press onPress={() => void store.refreshAttention()} label={t("a11y.retryAttention")} variant="ghost" size="xs">
            <Text class="text-(--size-caption) text-muted-foreground">{t("attention.retry")}</Text>
          </Press>
        </View>
      </If>
    </View>
  );
}

function AttentionRow(props: {
  entry: () => AttentionEntry;
  onOpen: () => void;
  onLater: () => void;
}) {
  const decision = () => props.entry().kind === "decision";
  return (
    <View class="flex-row items-start gap-1 rounded-(--radius-control)" style={transitionStyle("background-color", "fast")}>
      <Press
        row
        testID={`attention-item-${props.entry().instructionId ?? props.entry().id}`}
        label={props.entry().title}
        disclosure
        onPress={props.onOpen}
        class="flex-1 min-w-0 flex-row items-start gap-2 px-2 py-1.5 justify-start rounded-(--radius-control) hover:bg-hover/60"
      >
        <View class="flex-1 min-w-0 flex-col gap-0.5">
          <Text
            class={`text-(--size-label) leading-[1.45] ${decision() ? "text-ink font-medium" : "text-muted-foreground"}`}
            style={{ numberOfLines: 2 }}
          >
            {props.entry().title}
          </Text>
          <If when={props.entry().context}>
            <Text
              testID={`attention-reason-${props.entry().instructionId ?? props.entry().id}`}
              class={`text-(--size-caption) ${decision() ? "text-warn" : "text-subtle"}`}
              style={{ numberOfLines: 1 }}
            >
              {props.entry().context}
            </Text>
          </If>
        </View>
        <Glyph mark="›" class="mt-1" />
      </Press>
      <Press
        variant="ghost"
        size="xs"
        testID={`attention-later-${props.entry().id}`}
        label={t("attention.later")}
        onPress={props.onLater}
        class="shrink-0 mt-0.5"
      >
        <Text class="text-(--size-caption) text-subtle">{t("attention.later")}</Text>
      </Press>
    </View>
  );
}
