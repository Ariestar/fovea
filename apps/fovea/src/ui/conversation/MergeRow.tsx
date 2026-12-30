import { Text, View } from "nsh";
import { Badge, Press } from "../atoms";
import type { ConversationMerge } from "../../model";
import type { FoveaStore } from "../../store";
import { t } from "nsh/i18n";

/** A persisted merge record at the end of the target branch. */
export function MergeRow(props: { store: FoveaStore; merge: () => ConversationMerge }) {
  const source = () =>
    props.store.conversations().find((item) => item.id === props.merge().sourceId) ?? null;
  return (
    <View
      testID={`merge-record-${props.merge().id}`}
      class="flex-col gap-[4px] py-[6px]"
    >
      <View class="flex-row items-center gap-[6px] min-w-0">
        <Badge text="Merge" tone="ok" />
        <Text class="text-(--size-caption) text-muted-foreground">{t("row.from")}</Text>
        <Press
          onPress={() => {
            const item = source();
            if (item) void props.store.selectConversation(item.id);
          }}
          label={t("row.from")}
          class="h-[22px] px-[3px] min-w-0"
        >
          <Text class="shrink min-w-0 text-(--size-caption) text-ink" style={{ numberOfLines: 1 }}>
            {source()?.title ?? props.merge().sourceId}
          </Text>
        </Press>
        <If when={props.merge().messageIds.length > 0}>
          <Text class="shrink text-(--size-caption) font-mono text-subtle">
            {t("row.messagesCount", { count: props.merge().messageIds.length })}
          </Text>
        </If>
      </View>
      <View class="rounded-(--radius-control) border border-rule-soft bg-surface px-[10px] py-[8px]">
        <View selectable>
          <Text class="text-(--size-label) leading-[1.6] text-ink">{props.merge().summary}</Text>
        </View>
      </View>
    </View>
  );
}
