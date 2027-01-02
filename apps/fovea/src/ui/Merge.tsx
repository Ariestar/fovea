import { signal, Text, View } from "nsh";

import { t } from "nsh/i18n";
import { PageDialog } from "./PageDialog";
import { Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { areaClass, dialogActionClass } from "./dialogParts";
import type { FoveaStore } from "../store";
import { Textarea } from "nsh-ui";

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
    <PageDialog
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      title={t("dialog.merge.title")}
      leading={<Glyph mark="⑂" />}
      backTestID="merge-close"
      class="max-w-[620px]"
    >
      <View class="flex-row items-center gap-1.5 min-w-0">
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

      <View class="flex-col gap-1">
        <Text class="text-(--size-caption) font-mono text-subtle">{t("dialog.merge.summary").toUpperCase()}</Text>
        <Textarea
          testID="merge-summary"
          accessibilityLabel={t("a11y.mergeSummary")}
          value={summary()}
          onChange={(event) => summary.set(event.value)}
          placeholder={t("dialog.merge.placeholder")}
          submitBehavior="newline"
          autoFocus
          class={`${areaClass} min-h-[88px] max-h-[180px]`}
        />
      </View>

      <If when={error()}>
        <Text testID="merge-error" accessibilityLiveRegion="assertive" class="text-(--size-label) text-danger">
          {error() ?? ""}
        </Text>
      </If>

      <View class="flex-row items-center gap-1.5 pt-0.5">
        <View class="flex-1" />
        <Press onPress={props.onClose} label={t("common.cancel")} class={dialogActionClass}>
          <Text class="text-(--size-label) text-muted-foreground">{t("common.cancel")}</Text>
        </Press>
        <Press variant="primary"
          onPress={() => {
            void confirm();
          }}
          disabled={!canMerge()}
          testID="merge-confirm"
          label={t("dialog.merge.confirm")}
          class="h-[30px] px-3"
        >
          <Text class="text-(--size-label) text-primary-foreground font-medium">
            {busy() ? t("dialog.merge.busy") : t("dialog.merge.confirm")}
          </Text>
        </Press>
      </View>
    </PageDialog>
  );
}
