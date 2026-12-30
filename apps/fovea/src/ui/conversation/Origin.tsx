import { createMotion, reduceMotion, Text, View } from "nsh";
import { Glyph, Press } from "../atoms";
import { branchTransition, motionTokens } from "../motion";
import type { FoveaStore } from "../../store";
import { t } from "nsh/i18n";

/** Branch origin strip: parent link, merge action and evidence shortcut. */
export function ConversationOrigin(props: {
  store: FoveaStore;
  onMergeParent: () => void;
}) {
  const store = props.store;
  const parent = () => store.parentOf();
  const stripMotion = createMotion({
    initial: { opacity: 0, translateX: -16 },
    enter: {
      duration: motionTokens.duration.emphasized,
      easing: motionTokens.easing.enter,
      keyframes: { opacity: [0, 1], translateX: [-16, 0] },
    },
  });

  return (
    <If when={parent()}>
      <View
        testID="origin-strip"
        class="flex-col gap-[6px] pt-[4px] pb-[12px]"
        style={stripMotion.style}
      >
        <View class="flex-row items-center gap-[8px]">
          <View
            sharedElement={reduceMotion() ? undefined : `fork:${store.conversationId()}`}
            sharedTransition={branchTransition.enter}
          >
            <Glyph mark="⑂" />
          </View>
          <Text class="text-(--size-caption) text-muted-foreground">{t("row.inheritedFrom")}</Text>
          <Press
            onPress={() => {
              const source = parent();
              if (source) void store.selectConversation(source.id);
            }}
            testID="origin-parent"
            label={parent()?.title ?? ""}
            class="h-[28px] px-[8px] bg-surface max-w-[55%] min-w-0"
          >
            <Text class="shrink min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
              {parent()?.title ?? ""}
            </Text>
          </Press>
          <View class="flex-1" />
          <Press
            onPress={props.onMergeParent}
            testID="merge-into-parent"
            label="Merge into parent"
            class="h-[28px] px-[8px] border border-rule-soft"
          >
            <Text class="text-(--size-caption) text-muted-foreground">Merge into parent</Text>
          </Press>
        </View>
      </View>
    </If>
  );
}
