import { Text, View } from "nsh";
import { Glyph, Press } from "../atoms";
import type { FoveaStore } from "../../store";

/** Branch origin strip: parent link, merge action and evidence shortcut. */
export function ConversationOrigin(props: {
  store: FoveaStore;
  onShowEvidence: () => void;
  onMergeParent: () => void;
}) {
  const store = props.store;
  const parent = () => store.parentOf();
  return (
    <If when={parent()}>
      <View class="flex-col gap-[6px] pt-[4px] pb-[12px]">
        <View class="flex-row items-center gap-[8px]">
          <Glyph mark="⑂" />
          <Text class="text-(--size-caption) text-muted-foreground">承自</Text>
          <Press
            onPress={() => {
              const source = parent();
              if (source) void store.selectConversation(source.id);
            }}
            label={`返回上级分支：${parent()?.title ?? ""}`}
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
          <Press
            onPress={props.onShowEvidence}
            label="查看来源上下文"
            class="h-[28px] px-[6px]"
          >
            <Text class="text-(--size-caption) text-muted-foreground">查看来源</Text>
          </Press>
        </View>
      </View>
    </If>
  );
}
