import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Collapsible } from "nsh/base";
import { Dot, Glyph, Press } from "../atoms";
import { animateLayout, motionSpring, transitionStyle } from "../motion";
import { attentionReason, toneDotClass, toneTextClass } from "./format";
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
  });
  const snapshot = () => store.attention();
  const needs = () => snapshot()?.needsHuman ?? [];
  const permissions = () => store.pendingPermissions();
  const machine = () => (store.showMachineActivity() ? snapshot()?.machine ?? [] : []);
  const settled = () => snapshot()?.settled ?? [];
  const total = () =>
    needs().length + permissions().length + machine().length + settled().length;
  const active = () => needs().length + permissions().length;
  const error = () => store.attentionError();
  const retry = () => {
    void store.refreshAttention();
  };

  return (
    <View class="flex-col gap-[4px]">
      <If when={total() > 0}>
        <View testID="attention-queue" class="flex-col gap-[10px]">
          <If when={needs().length > 0 || permissions().length > 0}>
            <View testID="attention-needs" class="flex-col gap-[1px]">
              <View class="flex-row items-center gap-[6px] px-[8px] pb-[2px]">
                <Text class="flex-1 text-(--size-caption) font-medium text-warn">
                  Needs you
                </Text>
                <Text testID="attention-count" class="text-(--size-caption) font-medium text-warn">
                  {String(active())}
                </Text>
              </View>
              <If when={permissions().length > 0}>
                <View testID="attention-permissions" class="flex-col gap-[1px]">
                  <Each of={permissions()} key={(prompt) => `${prompt.conversationId}:${prompt.requestId}`}>
                    {(prompt) => (
                      <Press
                        testID={`attention-permission-${prompt().requestId}`}
                        label={prompt().title}
                        onPress={() => {
                          if (store.conversationId() !== prompt().conversationId) {
                            void store.selectConversation(prompt().conversationId);
                          }
                          props.onFocusPermission?.();
                        }}
                        class="flex-row items-center gap-[8px] px-[8px] py-[7px] justify-start rounded-(--radius-inner) hover:bg-hover/60"
                      >
                        <Dot tone="run" />
                        <View class="flex-1 min-w-0 flex-col gap-[1px]">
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
            <View testID="attention-machine" class="flex-col gap-[1px]">
              <Text class="px-[8px] text-(--size-caption) font-medium text-subtle">
                Quietly running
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

          <If when={settled().length > 0}>
            <Collapsible
              open={settledOpen()}
              reveal
              revealSpring={motionSpring("reveal")}
              content={
                <View testID="attention-settled" class="flex-col gap-[1px] pt-[1px]">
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
              }
            >
              <Press
                testID="attention-settled-toggle"
                expanded={settledOpen()}
                onPress={() => {
                  animateLayout("fast");
                  settledOpen.set(!settledOpen());
                }}
                label="Settled"
                class="h-[28px] px-[8px] gap-[7px] justify-start"
              >
                <Glyph
                  mark="›"
                  style={{ transform: settledOpen() ? "rotate(90deg)" : "rotate(0deg)" }}
                />
                <Text class="flex-1 text-(--size-caption) text-subtle">Settled</Text>
                <Text class="text-(--size-caption) text-subtle opacity-70">
                  {String(settled().length)}
                </Text>
              </Press>
            </Collapsible>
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
    <View class={`flex-row items-center gap-[6px] ${props.padded ? "px-[4px] pt-[2px]" : "px-[6px]"}`}>
      <Text
        testID="attention-error"
        class="flex-1 text-(--size-caption) text-subtle"
        style={{ numberOfLines: 2 }}
      >
        {t("attention.unavailable", { error: props.error() ?? "" })}
      </Text>
      <Press onPress={props.onRetry} label={t("a11y.retryAttention")} class="h-[22px] px-[5px]">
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
      class={`rounded-(--radius-inner) ${props.active ? "bg-surface" : ""}`}
      style={transitionStyle("background-color", "fast")}
    >
      <Press
        testID={`attention-item-${props.item().id}`}
        label={props.item().title}
        expanded={props.active}
        onPress={props.onPress}
        class="flex-row items-start gap-[8px] px-[8px] py-[8px] justify-start rounded-(--radius-inner) hover:bg-hover/60"
      >
        <View
          class={`mt-[5px] w-[6px] h-[6px] rounded-full shrink-0 ${toneDotClass(info().tone)}`}
        />
        <View class="flex-1 min-w-0 flex-col gap-[2px]">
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
        <Glyph mark="›" class="mt-[4px]" />
      </Press>
    </View>
  );
}
