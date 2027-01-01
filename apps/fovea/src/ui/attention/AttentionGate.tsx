import { effect, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Glyph, Press } from "../atoms";
import { attentionReason } from "./format";
import { primaryDecisionFor } from "./selection";
import type { FoveaStore } from "../../store";

/** One page-level gate for the current decision; other attention stays in navigation. */
export function AttentionGate(props: { store: FoveaStore; onOpen: (id: string) => void }) {
  const store = props.store;
  const decision = () => primaryDecisionFor(store);
  effect(() => {
    store.homeId();
    void store.loadAttentionReceipts();
    void store.loadAttentionDeadlines();
  });
  return (
    <If when={decision()}>
      {(item) => {
        const info = () => attentionReason(item());
        return (
          <View testID="attention-gate" class="shrink-0 border-b border-rule-soft bg-warn-bg px-4 py-2">
            <View class="w-full max-w-[1040px] mx-auto">
              <Press
                row
                testID="attention-gate-open"
                label={`${t("attention.openDecision")} · ${item().title}`}
                onPress={() => props.onOpen(item().id)}
                class="min-h-11 gap-3 justify-start rounded-(--radius-control) px-1 py-1.5"
              >
                <Glyph mark="◇" class="text-warn" />
                <View class="flex-1 min-w-0 flex-col gap-0.5">
                  <Text class="text-(--size-caption) font-semibold text-warn">{t("attention.needs")}</Text>
                  <Text class="text-(--size-title) font-semibold leading-[1.35] text-ink" style={{ numberOfLines: 2 }}>
                    {item().title}
                  </Text>
                  <Text class={`text-(--size-caption) ${info().tone === "danger" ? "text-danger" : "text-warn"}`} style={{ numberOfLines: 1 }}>
                    {info().label}
                  </Text>
                  <If when={info().hint}>
                    <Text class="text-(--size-caption) leading-[1.5] text-muted-foreground" style={{ numberOfLines: 2 }}>
                      {info().hint ?? ""}
                    </Text>
                  </If>
                </View>
                <Text class="shrink-0 text-(--size-caption) font-medium text-warn">{t("attention.openDecision")}</Text>
                <Glyph mark="›" class="text-warn" />
              </Press>
            </View>
          </View>
        );
      }}
    </If>
  );
}
