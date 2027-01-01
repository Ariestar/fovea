import { effect, reduceMotion, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from "nsh-ui";
import { Glyph, Press } from "../atoms";
import { animateList, branchTransition, dimStyle, transitionStyle } from "../motion";
import { attentionReason, toneTextClass } from "./format";
import { attentionGateMinHeight, primaryDecisionFor } from "./selection";
import type { InstructionView } from "../../model";
import type { FoveaStore } from "../../store";

/**
 * Prototype-style "Now / Attention" queue. Hidden when there is nothing real
 * to show; needsHuman rows are loud, machine rows quiet, settled folded.
 */
export function AttentionQueue(props: {
  store: FoveaStore;
  activeInstructionId: string | null;
  onOpenInstruction: (instructionId: string) => void;
  onFocusPermission?: () => void;
}) {
  const store = props.store;
  const settledOpen = signal(false);
  effect(() => {
    store.homeId();
    settledOpen.set(false);
    void store.loadAttentionReceipts();
    void store.loadAttentionDeadlines();
  });
  const receipts = () => store.attentionReceipts();
  const snapshot = () => store.attention();
  const deadlineOf = (id: string) => store.attentionDeadlines()[id] ?? Number.POSITIVE_INFINITY;
  const sortByDeadline = <T extends { id: string }>(items: T[]) =>
    [...items].sort((left, right) => deadlineOf(left.id) - deadlineOf(right.id));
  const needs = () =>
    sortByDeadline(snapshot()?.needsHuman ?? []).filter(
      (item) => windowSize().height < attentionGateMinHeight || item.id !== primaryDecisionFor(store)?.id,
    );
  const permissions = () => store.pendingPermissions();
  const machine = () =>
    sortByDeadline(store.showMachineActivity() ? snapshot()?.machine ?? [] : []);
  const settled = () => snapshot()?.settled ?? [];
  const total = () =>
    needs().length + permissions().length + machine().length + settled().length;
  const active = () => needs().length + permissions().length;
  const error = () => store.attentionError();
  const retry = () => {
    void store.refreshAttention();
  };

  return (
    <View class="flex-col gap-1">
      <If when={total() > 0}>
        <View testID="attention-queue" class="flex-col gap-3">
          <If when={needs().length > 0 || permissions().length > 0}>
            <View testID="attention-needs" class="flex-col gap-0.5 rounded-(--radius-panel) border border-rule-soft bg-warn-bg p-1.5">
              <View class="flex-row items-center gap-2 px-2 pt-1 pb-1">
                <Text class="flex-1 text-(--size-caption) font-semibold text-warn">
                  {t("attention.needs")}
                </Text>
                <Text testID="attention-count" class="text-(--size-caption) tabular-nums font-medium text-warn">
                  {String(active())}
                </Text>
              </View>
              <If when={permissions().length > 0}>
                <View testID="attention-permissions" class="flex-col gap-px">
                  <Each
                    of={permissions()}
                    key={(prompt) =>
                      `${prompt.homeId}:${prompt.conversationId}:${prompt.runId}:${prompt.requestId}`
                    }
                  >
                    {(prompt) => (
                      <Press row
                        testID={`attention-permission-${prompt().requestId}`}
                        label={prompt().title}
                        onPress={() => {
                          const target = prompt();
                          if (store.homeId() !== target.homeId) {
                            void store
                              .selectHome(target.homeId)
                              .then(() => store.selectConversation(target.conversationId));
                          } else if (store.conversationId() !== target.conversationId) {
                            void store.selectConversation(target.conversationId);
                          }
                          props.onFocusPermission?.();
                        }}
                        class="flex-row items-center gap-2 px-2 py-2 justify-start rounded-(--radius-control) hover:bg-hover/60"
                      >
                        <View class="flex-1 min-w-0 flex-col gap-px">
                          <Text
                            class="text-(--size-label) font-medium text-ink"
                            style={{ numberOfLines: 1 }}
                          >
                            {prompt().title}
                          </Text>
                          <Text class="text-(--size-caption) text-warn" style={{ numberOfLines: 1 }}>
                            {prompt().conversationTitle}
                            {" · "}
                            {t("attention.waitingAuth")}
                          </Text>
                        </View>
                        <Glyph mark="›" />
                      </Press>
                    )}
                  </Each>
                </View>
              </If>
              <Each of={needs()} key={(item) => item.id}>
                {(item) => (
                  <AttentionItemRow
                    item={item}
                    active={props.activeInstructionId === item().id}
                    needsHuman
                    onPress={() => props.onOpenInstruction(item().id)}
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={machine().length > 0}>
            <View testID="attention-machine" class="flex-col gap-0.5 py-1" style={dimStyle(store.spotlight(), "secondary")}>
              <Text class="px-2 pb-1 text-(--size-caption) font-medium text-subtle">
                {t("attention.machine")}
              </Text>
              <Each of={machine()} key={(item) => item.id}>
                {(item) => (
                  <AttentionItemRow
                    item={item}
                    active={props.activeInstructionId === item().id}
                    needsHuman={false}
                    onPress={() => props.onOpenInstruction(item().id)}
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={receipts().length > 0}>
            <View testID="attention-receipts" class="flex-col gap-1 rounded-(--radius-control) border border-rule-soft bg-surface px-2.5 py-2" style={dimStyle(store.spotlight(), "secondary")}>
              <Text class="text-(--size-caption) font-medium text-subtle">{t("attention.receipts")}</Text>
              <Each of={receipts().slice(-3).reverse()} key={(item) => item.id}>
                {(item) => (
                  <Text class="text-(--size-caption) font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {item().instructionId} · {item().action} v{item().version}
                  </Text>
                )}
              </Each>
            </View>
          </If>
          <If when={settled().length > 0}>
            <View style={dimStyle(store.spotlight(), "secondary")}>
            <Accordion
              value={settledOpen() ? ["settled"] : []}
              onChange={({ value }) => {
                animateList("fast", "drop", "fade");
                settledOpen.set(value.includes("settled"));
              }}
            >
              <AccordionItem value="settled" class="border-b-0">
                <AccordionTrigger
                  testID="attention-settled-toggle"
                  accessibilityLabel={t("attention.settled")}
                  class="h-8 px-2 gap-2 justify-start rounded-(--radius-control)"
                  iconClass="hidden"
                >
                  <View class="flex-1 min-w-0 flex-row items-center gap-2">
                    <Glyph
                      mark="›"
                      style={{ transform: settledOpen() ? "rotate(90deg)" : "rotate(0deg)" }}
                    />
                    <Text class="flex-1 text-(--size-caption) text-subtle">{t("attention.settled")}</Text>
                    <Text class="text-(--size-caption) text-subtle">{String(settled().length)}</Text>
                  </View>
                </AccordionTrigger>
                <AccordionPanel class="p-0">
                  <View testID="attention-settled" class="flex-col gap-px pt-px">
                    <Each of={settled()} key={(item) => item.id}>
                      {(item) => (
                        <AttentionItemRow
                          item={item}
                          active={props.activeInstructionId === item().id}
                          needsHuman={false}
                          onPress={() => props.onOpenInstruction(item().id)}
                        />
                      )}
                    </Each>
                  </View>
                </AccordionPanel>
              </AccordionItem>
            </Accordion>
            </View>
          </If>

          <If when={error()}>
            <AttentionError error={error} onRetry={retry} padded />
          </If>
        </View>
      </If>

      <If when={total() === 0 && error()}>
        <AttentionError error={error} onRetry={retry} />
      </If>
    </View>
  );
}

function AttentionError(props: {
  error: () => string | null;
  onRetry: () => void;
  padded?: boolean;
}) {
  return (
    <View class={`flex-row items-center gap-2 ${props.padded ? "px-1 pt-1" : "px-2"}`}>
      <Text
        testID="attention-error"
        class="flex-1 text-(--size-caption) text-subtle"
        style={{ numberOfLines: 2 }}
      >
        {t("attention.unavailable", { error: props.error() ?? "" })}
      </Text>
      <Press onPress={props.onRetry} label={t("a11y.retryAttention")} variant="ghost" size="xs">
        <Text class="text-(--size-caption) text-muted-foreground">{t("attention.retry")}</Text>
      </Press>
    </View>
  );
}

function AttentionItemRow(props: {
  item: () => InstructionView;
  needsHuman: boolean;
  active: boolean;
  onPress: () => void;
}) {
  const info = () => attentionReason(props.item());
  return (
    <View
      class={`rounded-(--radius-control) ${props.active ? "bg-sidebar-accent" : ""}`}
      sharedBounds={reduceMotion() || props.active ? undefined : `attention:${props.item().id}`}
      sharedResize="clip"
      sharedTransition={branchTransition.enter}
      style={transitionStyle("background-color", "fast")}
    >
      <Press row
        testID={`attention-item-${props.item().id}`}
        label={props.item().title}
        expanded={props.active}
        disclosure
        onPress={props.onPress}
        class="flex-row items-start gap-2 px-2 py-1.5 justify-start rounded-(--radius-control) hover:bg-hover/60"
      >
        <View class="flex-1 min-w-0 flex-col gap-0.5">
          <Text
            class={`text-(--size-label) leading-[1.45] ${
              props.needsHuman ? "text-ink font-medium" : "text-muted-foreground"
            }`}
            style={{ numberOfLines: 2 }}
          >
            {props.item().title}
          </Text>
          <Text
            testID={`attention-reason-${props.item().id}`}
            class={`text-(--size-caption) ${toneTextClass(info().tone)}`}
            style={{ numberOfLines: 1 }}
          >
            {info().label}
          </Text>
          <If when={info().hint}>
            <Text
              testID={`attention-hint-${props.item().id}`}
              class="text-(--size-caption) text-subtle leading-[1.5]"
              style={{ numberOfLines: 2 }}
            >
              {info().hint ?? ""}
            </Text>
          </If>
        </View>
        <Glyph mark="›" class="mt-1" />
      </Press>
    </View>
  );
}
