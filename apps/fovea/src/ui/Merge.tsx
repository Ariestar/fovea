import { signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { areaClass, dialogActionClass, dialogClass } from "./dialogParts";
import type { FoveaStore } from "../store";

export interface MergeSeed {
  sourceId: string;
  targetId: string;
  summary: string;
  /** Id of the assistant message the summary was prefilled from, when any. */
  messageId: string | null;
}

/** Confirms a branch merge; failures show the backend's reason and never fake success. */
export function MergeDialog(props: { store: FoveaStore; seed: MergeSeed; onClose: () => void }) {
  const store = props.store;
  const summary = signal(props.seed.summary);
  const error = signal<string | null>(null);
  const busy = signal(false);
  const sourceTitle = () =>
    store.conversations().find((item) => item.id === props.seed.sourceId)?.title ??
    props.seed.sourceId;
  const targetTitle = () =>
    store.conversations().find((item) => item.id === props.seed.targetId)?.title ??
    props.seed.targetId;
  const canMerge = () => summary().trim().length > 0 && !busy();

  const confirm = async () => {
    if (!canMerge()) return;
    busy.set(true);
    error.set(null);
    const result = await store.mergeConversation({
      sourceId: props.seed.sourceId,
      targetId: props.seed.targetId,
      summary: summary(),
      ...(props.seed.messageId ? { messageIds: [props.seed.messageId] } : {}),
    });
    busy.set(false);
    if (result.error) {
      error.set(result.error);
      return;
    }
    props.onClose();
  };

  return (
    <Dialog
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      accessibilityLabel="Merge into parent"
      accessibilityDescription="把当前分支的结论合入父分支；不会改写源分支。"
      class={`${dialogClass} max-w-[520px]`}
      backdropClass="bg-scrim/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="⑂" />
        <Text class="flex-1 text-(--size-title) font-semibold text-ink">Merge into parent</Text>
        <Press onPress={props.onClose} testID="merge-close" label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <View class="flex-row items-center gap-[6px] min-w-0">
        <Text
          class="shrink text-(--size-caption) text-muted-foreground"
          style={{ numberOfLines: 1 }}
        >
          {sourceTitle()}
        </Text>
        <Text class="text-(--size-caption) text-subtle">→</Text>
        <Text class="shrink text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
          {targetTitle()}
        </Text>
      </View>

      <Text class="text-(--size-caption) text-muted-foreground leading-[1.6]">
        合入只记录在父分支末尾，不改写当前分支，也不会伪装成 Agent 消息。
      </Text>

      <View class="flex-col gap-[4px]">
        <Text class="text-(--size-caption) font-mono text-subtle">SUMMARY</Text>
        <Input
          testID="merge-summary"
          accessibilityLabel="合入摘要"
          value={summary()}
          onChange={(event) => summary.set(event.value)}
          placeholder="写一句要合入父分支的结论"
          multiline
          submitBehavior="newline"
          autoFocus
          class={`${areaClass} min-h-[88px] max-h-[180px]`}
          scrollbar={false}
        />
      </View>

      <If when={error()}>
        <Text testID="merge-error" class="text-(--size-label) text-danger">
          {error() ?? ""}
        </Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <View class="flex-1" />
        <Press onPress={props.onClose} label="取消" class={dialogActionClass}>
          <Text class="text-(--size-label) text-muted-foreground">取消</Text>
        </Press>
        <Press
          onPress={() => {
            void confirm();
          }}
          disabled={!canMerge()}
          testID="merge-confirm"
          label="确认合入"
          class="h-[30px] px-[13px] bg-ink"
        >
          <Text class="text-(--size-label) text-background font-medium">
            {busy() ? "合入中…" : "确认合入"}
          </Text>
        </Press>
      </View>
    </Dialog>
  );
}
