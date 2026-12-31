import { computed, effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Textarea } from "nsh-ui";
import type { FoveaStore } from "../../store";
import { Badge, Glyph, Press } from "../atoms";
import {
  addReviewNote, clearReviewNotes, formatReviewNotes, isReviewNoteStale, matchesReviewTarget,
  notesForScope, removeReviewNote, reviewStorageError,
} from "../review";
import type { ReviewSide, ReviewTarget } from "../review";

export function ReviewFeedback(props: {
  store: FoveaStore;
  prefix: "git" | "editor";
  target: () => ReviewTarget;
  range: () => { side: ReviewSide; start: number; end: number } | null;
}) {
  const store = props.store;
  const scope = () => store.terminalScopeKey();
  const notes = () => {
    const key = scope();
    return key ? notesForScope(key) : [];
  };
  const text = signal("");
  const path = computed(() => props.target().path);
  effect(() => {
    scope();
    path();
    text.set("");
  });
  const add = () => {
    const key = scope();
    const body = text().trim();
    if (!key || !body) return;
    const { path, source, revision } = props.target();
    const range = props.range();
    addReviewNote({
      scope: key, path, revision, text: body,
      ...(source === "editor" ? { source } : {}),
      fileLevel: !range, side: range?.side ?? "new", start: range?.start ?? 0, end: range?.end ?? 0,
    });
    text.set("");
  };
  const attach = () => {
    const owner = scope();
    const current = notes();
    if (!owner || !current.length) return;
    const key = store.draftKey();
    if (!key) {
      store.showNotice(t("workspace.noComposer"));
      return;
    }
    const existing = store.drafts()[key] ?? "";
    const block = formatReviewNotes(current, props.target());
    store.setDraft(key, existing ? `${existing}\n\n${block}` : block);
    clearReviewNotes(owner);
    store.showNotice(t("workspace.notesAttached"));
  };
  return (
    <View class="flex-col gap-[6px]">
      <If when={reviewStorageError()}>
        <Text testID="review-storage-error" class="text-(--size-caption) text-warn">{t("workspace.reviewStorageError")}</Text>
      </If>
      <Textarea
        testID={`${props.prefix}-review-note`}
        accessibilityLabel={t("workspace.addReview")}
        value={text()}
        onChange={(event) => text.set(event.value)}
        placeholder={t("workspace.reviewPlaceholder")}
        submitBehavior="newline"
        class="w-full min-h-[52px] max-h-[140px]"
      />
      <View class="flex-row items-center gap-[6px]">
        <Press testID={`${props.prefix}-review-add`} label={t("workspace.addReview")}
          disabled={!scope() || !text().trim()} onPress={add}
          class="h-[28px] px-[9px] rounded-(--radius-control) border border-rule-soft">
          <Text class="text-(--size-caption) text-ink">{t("workspace.addNote")}</Text>
        </Press>
        <Press primary testID={`${props.prefix}-review-attach`} label={t("workspace.attachNotes")}
          disabled={!notes().length} onPress={attach} class="h-[28px] px-[9px] rounded-(--radius-control)">
          <Text class="text-(--size-caption) text-background font-medium">
            {t("review.attachAll", { count: notes().length })}
          </Text>
        </Press>
      </View>
      <Each of={notes()} key={(note) => note.id}>
        {(note) => (
          <View testID={`${props.prefix}-review-item-${note().id}`} class="flex-row items-start gap-[6px] pt-[2px]">
            <If when={matchesReviewTarget(note(), props.target()) && isReviewNoteStale(note(), props.target().revision)}>
              <Badge text={t("attention.stale")} tone="warn" />
            </If>
            <View class="flex-1 min-w-0 flex-col">
              <Text class="text-(--size-caption) text-subtle">
                {note().path ?? t("workspace.allChanges")}
                {note().fileLevel ? "" : ` · ${note().side === "old" ? t("workspace.lineOld", { line: note().start + 1 }) : `L${note().start + 1}`}${note().end === note().start ? "" : `-${note().end + 1}`}`}
              </Text>
              <Text class="text-(--size-caption) text-muted-foreground leading-[1.5]">{note().text}</Text>
            </View>
            <Press testID={`${props.prefix}-review-remove-${note().id}`} label={t("workspace.removeReview")}
              onPress={() => removeReviewNote(note().id)} class="w-[22px] h-[22px] shrink-0">
              <Glyph mark="×" />
            </Press>
          </View>
        )}
      </Each>
    </View>
  );
}
