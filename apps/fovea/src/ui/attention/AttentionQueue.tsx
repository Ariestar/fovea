import { effect, signal, Text, View } from "nsh";
import { Collapsible } from "nsh/base";
import { Glyph, Press } from "../atoms";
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
  onOpenInstruction: (instructionId: string) => void;
}) {
  const store = props.store;
  const settledOpen = signal(false);
  effect(() => {
    store.homeId();
    settledOpen.set(false);
  });
  const snapshot = () => store.attention();
  const needs = () => snapshot()?.needsHuman ?? [];
  const machine = () => snapshot()?.machine ?? [];
  const settled = () => snapshot()?.settled ?? [];
  const total = () => needs().length + machine().length + settled().length;
  const active = () => needs().length + machine().length;
  const error = () => store.attentionError();
  const retry = () => {
    void store.refreshAttention();
  };

  return (
    <View class="flex-col gap-[6px]">
      <If when={total() > 0}>
        <View
          testID="attention-queue"
          class="flex-col gap-[2px] rounded-(--radius-panel) border border-rule-soft bg-card p-[8px]"
          style={transitionStyle("background-color, border-color", "normal")}
        >
          <View class="flex-row items-center gap-[6px] px-[4px] pb-[4px]">
            <Text class="flex-1 text-(--size-caption) font-mono font-semibold tracking-[0.08em] text-subtle">
              ATTENTION
            </Text>
            <If when={active() > 0}>
              <View testID="attention-count" class="rounded-full bg-warn-bg px-[5px]">
                <Text class="text-(--size-caption) font-mono font-semibold text-warn">
                  {String(active())}
                </Text>
              </View>
            </If>
          </View>

          <If when={needs().length > 0}>
            <View testID="attention-needs" class="flex-col gap-[2px]">
              <Text class="px-[4px] text-(--size-caption) font-mono text-warn">
                Needs you · {String(needs().length)}
              </Text>
              <Each of={needs()} key={(item) => item.id}>
                {(item) => (
                  <AttentionItemRow
                    item={item}
                    needsHuman
                    onPress={() => props.onOpenInstruction(item().id)}
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={machine().length > 0}>
            <View testID="attention-machine" class="flex-col gap-[2px]">
              <Text class="px-[4px] text-(--size-caption) font-mono text-subtle">
                Quietly running · {String(machine().length)}
              </Text>
              <Each of={machine()} key={(item) => item.id}>
                {(item) => (
                  <AttentionItemRow
                    item={item}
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
                <View testID="attention-settled" class="flex-col gap-[2px] pt-[2px]">
                  <Each of={settled()} key={(item) => item.id}>
                    {(item) => (
                      <AttentionItemRow
                        item={item}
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
                class="h-[28px] px-[6px] gap-[7px] justify-start"
              >
                <Glyph
                  mark="›"
                  style={{ transform: settledOpen() ? "rotate(90deg)" : "rotate(0deg)" }}
                />
                <Text class="flex-1 text-(--size-caption) text-muted-foreground">Settled</Text>
                <Text class="text-(--size-caption) font-mono text-subtle">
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
        Attention 暂不可用：{props.error() ?? ""}
      </Text>
      <Press onPress={props.onRetry} label="重试加载 Attention" class="h-[22px] px-[5px]">
        <Text class="text-(--size-caption) text-muted-foreground">重试</Text>
      </Press>
    </View>
  );
}

function AttentionItemRow(props: {
  item: () => InstructionView;
  needsHuman: boolean;
  onPress: () => void;
}) {
  const info = () => attentionReason(props.item());
  const tint = () =>
    props.needsHuman ? (info().tone === "danger" ? "bg-danger-bg" : "bg-warn-bg") : "";
  return (
    <View
      class={`rounded-(--radius-control) ${tint()}`}
      style={transitionStyle("background-color", "fast")}
    >
      <Press
        testID={`attention-item-${props.item().id}`}
        label={`指令：${props.item().title}`}
        onPress={props.onPress}
        class="flex-row items-start gap-[7px] px-[6px] py-[6px] justify-start rounded-(--radius-control) hover:bg-hover/60"
      >
        <View
          class={`mt-[5px] w-[6px] h-[6px] rounded-full shrink-0 ${toneDotClass(info().tone)}`}
        />
        <View class="flex-1 min-w-0 flex-col gap-[1px]">
          <Text
            class={`text-(--size-label) ${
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
              class="text-(--size-caption) text-muted-foreground"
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
