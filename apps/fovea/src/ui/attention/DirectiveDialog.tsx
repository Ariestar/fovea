import { signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { Glyph, Press } from "../atoms";
import { transitionStyle } from "../motion";
import {
  areaClass,
  dialogActionClass,
  dialogClass,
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
    return /^[1-9]\d*$/.test(value) ? null : "maxAttempts 必须是 ≥1 的整数";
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
    <Dialog
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      accessibilityLabel="New directive"
      accessibilityDescription="声明等待条件与验收标准；授权与验收由 fovead 决定。"
      class={`${dialogClass} max-w-[540px] max-h-[84%]`}
      backdropClass="bg-scrim/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="◇" />
        <Text class="flex-1 text-(--size-title) font-semibold text-ink">New directive</Text>
        <Press onPress={props.onClose} testID="directive-close" label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <Labeled label="TITLE">
        <Input
          testID="directive-title"
          accessibilityLabel="指令标题"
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

      <Labeled label="CONDITION">
        <Input
          testID="directive-condition"
          accessibilityLabel="条件"
          value={condition()}
          onChange={(event) => condition.set(event.value)}
          placeholder="例如 pr-42（可留空）"
          autoCapitalize="none"
          autoCorrect={false}
          class={fieldClass}
        />
      </Labeled>
      <Text class="text-(--size-caption) text-muted-foreground">
        条件满足前安静等待；对应 dependencies [{`{"kind":"condition","key"}`}]。
      </Text>

      <Labeled label="ACCEPTANCE CRITERIA">
        <Input
          testID="directive-criteria"
          accessibilityLabel="验收标准"
          value={criteria()}
          onChange={(event) => criteria.set(event.value)}
          placeholder="每行一条，例如 docs build passes"
          multiline
          submitBehavior="newline"
          class={`${areaClass} min-h-[64px] max-h-[120px]`}
          scrollbar={false}
        />
      </Labeled>
      <Text class="text-(--size-caption) text-muted-foreground">
        每行转换为一条验收标准（至少一条）；不会替你预填标准。
      </Text>

      <View class="flex-row items-start gap-[8px]">
        <View class="flex-1 min-w-0">
          <Labeled label="REQUIRED CAPABILITY">
            <Input
              testID="directive-capability"
              accessibilityLabel="所需能力"
              value={capability()}
              onChange={(event) => capability.set(event.value)}
              placeholder="可选，如 doc.update"
              autoCapitalize="none"
              autoCorrect={false}
              class={fieldClass}
            />
          </Labeled>
        </View>
        <View class="w-[118px]">
          <Labeled label="MAX ATTEMPTS">
            <Input
              testID="directive-attempts"
              accessibilityLabel="最大尝试次数"
              value={attempts()}
              onChange={(event) => attempts.set(event.value)}
              placeholder="1"
              class={fieldClass}
            />
          </Labeled>
        </View>
      </View>

      <If when={attemptsError()}>
        <Text testID="directive-attempts-error" class="text-(--size-caption) text-danger">
          {attemptsError() ?? ""}
        </Text>
      </If>

      <If when={error()}>
        <Text testID="directive-error" class="text-(--size-label) text-danger">
          {error() ?? ""}
        </Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <Text class="flex-1 text-(--size-caption) text-subtle">
          授权与验收只能由 fovead / 校验器记录。
        </Text>
        <Press onPress={props.onClose} label="取消" class={dialogActionClass}>
          <Text class="text-(--size-label) text-muted-foreground">取消</Text>
        </Press>
        <Press
          onPress={() => {
            void submit();
          }}
          disabled={!canSubmit()}
          testID="directive-submit"
          label="创建指令"
          class="h-[30px] px-[13px] bg-ink"
        >
          <Text class="text-(--size-label) text-background font-medium">
            {busy() ? "创建中…" : "创建指令"}
          </Text>
        </Press>
      </View>
    </Dialog>
  );
}
