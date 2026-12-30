import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t } from "nsh/i18n";
import { PageDialog } from "../PageDialog";
import { Glyph, Press } from "../atoms";
import { transitionStyle } from "../motion";
import {
  areaClass,
  dialogActionClass,
  fieldClass,
  Labeled,
} from "../dialogParts";
import { criteriaFromLines } from "../../model";
import type { FoveaStore } from "../../store";

/** Minimal conditional-directive composer; authority and acceptance stay with fovead. */
export function DirectiveDialog(props: { store: FoveaStore; onClose: () => void }) {
  const store = props.store;
  const title = signal("");
  const condition = signal("");
  const criteria = signal("");
  const capability = signal("");
  const attempts = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);

  const parsedCriteria = () => criteriaFromLines(criteria());
  const attemptsError = () => {
    const value = attempts().trim();
    if (!value) return null;
    return /^[1-9]\d*$/.test(value) ? null : t("dialog.directive.attemptsInvalid");
  };
  const canSubmit = () =>
    title().trim().length > 0 &&
    parsedCriteria().length > 0 &&
    attemptsError() === null &&
    !busy();

  const submit = async () => {
    if (!canSubmit()) return;
    busy.set(true);
    error.set(null);
    const parsedAttempts = attempts().trim() ? Number(attempts().trim()) : undefined;
    const result = await store.createInstruction({
      title: title(),
      conditionKey: condition(),
      acceptanceCriteria: parsedCriteria(),
      requiredCapability: capability(),
      ...(parsedAttempts !== undefined ? { maxAttempts: parsedAttempts } : {}),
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
      title={t("dialog.directive.title")}
      leading={<Glyph mark="◇" />}
      backTestID="directive-close"
      class="max-w-[700px]"
    >
      <Labeled label={t("dialog.directive.titleField").toUpperCase()}>
        <Input
          testID="directive-title"
          accessibilityLabel={t("a11y.directiveTitle")}
          value={title()}
          onChange={(event) => title.set(event.value)}
          placeholder="Update docs after PR merges"
          autoFocus
          onSubmit={() => {
            void submit();
          }}
          class={fieldClass}
        />
      </Labeled>

      <Labeled label={t("dialog.directive.condition").toUpperCase()}>
        <Input
          testID="directive-condition"
          accessibilityLabel={t("a11y.directiveCondition")}
          value={condition()}
          onChange={(event) => condition.set(event.value)}
          placeholder="pr-42"
          autoCapitalize="none"
          autoCorrect={false}
          class={fieldClass}
        />
      </Labeled>
      <Labeled label={t("dialog.directive.criteria").toUpperCase()}>
        <Input
          testID="directive-criteria"
          accessibilityLabel={t("a11y.directiveCriteria")}
          value={criteria()}
          onChange={(event) => criteria.set(event.value)}
          placeholder={t("dialog.directive.criteriaPlaceholder")}
          multiline
          submitBehavior="newline"
          class={`${areaClass} min-h-[64px] max-h-[120px]`}
          scrollbar={false}
        />
      </Labeled>
      <View class="flex-row items-start gap-[8px]">
        <View class="flex-1 min-w-0">
          <Labeled label={t("dialog.directive.capability").toUpperCase()}>
            <Input
              testID="directive-capability"
              accessibilityLabel={t("a11y.directiveCapability")}
              value={capability()}
              onChange={(event) => capability.set(event.value)}
              placeholder="doc.update"
              autoCapitalize="none"
              autoCorrect={false}
              class={fieldClass}
            />
          </Labeled>
        </View>
        <View class="w-[118px]">
          <Labeled label={t("dialog.directive.attempts").toUpperCase()}>
            <Input
              testID="directive-attempts"
              accessibilityLabel={t("a11y.directiveAttempts")}
              value={attempts()}
              onChange={(event) => attempts.set(event.value)}
              placeholder="1"
              class={fieldClass}
            />
          </Labeled>
        </View>
      </View>

      <If when={attemptsError()}>
        <Text testID="directive-attempts-error" accessibilityLiveRegion="assertive" class="text-(--size-caption) text-danger">
          {attemptsError() ?? ""}
        </Text>
      </If>

      <If when={error()}>
        <Text testID="directive-error" accessibilityLiveRegion="assertive" class="text-(--size-label) text-danger">
          {error() ?? ""}
        </Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <View class="flex-1" />
        <Press onPress={props.onClose} label={t("common.cancel")} class={dialogActionClass}>
          <Text class="text-(--size-label) text-muted-foreground">{t("common.cancel")}</Text>
        </Press>
        <Press
          onPress={() => {
            void submit();
          }}
          disabled={!canSubmit()}
          testID="directive-submit"
          label={t("dialog.directive.create")}
          class="h-[30px] px-[13px] bg-ink"
        >
          <Text class="text-(--size-label) text-background font-medium">
            {busy() ? t("dialog.directive.creating") : t("dialog.directive.create")}
          </Text>
        </Press>
      </View>
    </PageDialog>
  );
}
