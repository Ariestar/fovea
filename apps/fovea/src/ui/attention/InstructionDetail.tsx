import { signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { Badge, Dot, Glyph, Press } from "../atoms";
import { transitionStyle } from "../motion";
import { dialogClass } from "../dialogParts";
import {
  acceptanceStateLabel,
  attentionReason,
  dependencyRows,
  dependencyStatusLabel,
  instructionStatusLabel,
  statusTone,
  toneTextClass,
} from "./format";
import type { InstructionView } from "../../model";
import type { FoveaStore } from "../../store";

function SectionLabel(props: { text: string }) {
  return <Text class="text-(--size-caption) font-mono text-subtle pt-[2px]">{props.text}</Text>;
}

/** Details of one directive; only real `availableActions` become buttons (cancel today). */
export function InstructionDetailDialog(props: {
  store: FoveaStore;
  instructionId: string;
  onClose: () => void;
}) {
  const store = props.store;
  const busy = signal(false);
  const error = signal<string | null>(null);
  const item = () => store.findInstruction(props.instructionId);
  const current = () => item() as InstructionView;
  const info = () => attentionReason(current());
  const canCancel = () => current().availableActions.includes("cancel");
  const rows = () => dependencyRows(current());

  const cancel = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    const result = await store.cancelInstruction(props.instructionId);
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
      accessibilityLabel="Directive 细节"
      accessibilityDescription="查看条件、验收标准与尝试预算；取消是唯一可用的修改。"
      class={`${dialogClass} max-w-[520px] max-h-[82%]`}
      backdropClass="bg-scrim/30"
    >
      <If
        when={item()}
        else={
          <Text class="text-(--size-label) text-muted-foreground">指令已不在当前列表中。</Text>
        }
      >
        <View class="flex-col gap-[10px]">
          <View class="flex-row items-start gap-[7px]">
            <Dot
              tone={
                current().status === "needsHuman"
                  ? info().tone === "danger"
                    ? "error"
                    : "run"
                  : current().status === "completed"
                    ? "ok"
                    : "idle"
              }
              class="mt-[7px]"
            />
            <Text
              testID="instruction-detail-title"
              class="flex-1 min-w-0 text-(--size-title) font-semibold text-ink"
              style={{ numberOfLines: 2 }}
            >
              {current().title}
            </Text>
            <Press onPress={props.onClose} testID="instruction-close" label="关闭" class="w-[24px] h-[24px]">
              <Glyph mark="×" />
            </Press>
          </View>

          <View class="flex-row items-center gap-[6px]">
            <Badge
              text={instructionStatusLabel(current())}
              tone={statusTone(current())}
            />
            <Text
              testID="instruction-detail-reason"
              class={`flex-1 text-(--size-caption) ${toneTextClass(info().tone)}`}
              style={{ numberOfLines: 1 }}
            >
              {info().label}
            </Text>
          </View>

          <If when={current().description}>
            <View selectable>
              <Text class="text-(--size-body) leading-[1.7] text-ink">
                {current().description ?? ""}
              </Text>
            </View>
          </If>

          <If when={current().detail || info().hint}>
            <View class="flex-col gap-[2px]">
              <SectionLabel text="DETAIL" />
              <Text class="text-(--size-label) leading-[1.6] text-muted-foreground">
                {info().hint ?? current().detail ?? ""}
              </Text>
              <If when={info().hint && current().detail && info().hint !== current().detail}>
                <Text class="text-(--size-caption) leading-[1.6] text-subtle">
                  fovead：{current().detail ?? ""}
                </Text>
              </If>
            </View>
          </If>

          <If when={current().requiredCapability || current().neededCapability}>
            <View class="flex-row items-center gap-[6px]">
              <Text class="text-(--size-caption) font-mono text-subtle">REQUIRED CAPABILITY</Text>
              <Text
                testID="instruction-capability"
                class="flex-1 text-(--size-label) font-mono text-muted-foreground"
              >
                {current().neededCapability ?? current().requiredCapability ?? ""}
              </Text>
            </View>
          </If>

          <If when={rows().length > 0}>
            <View class="flex-col gap-[3px]">
              <SectionLabel text="CONDITIONS" />
              <Each of={rows()} key="index">
                {(row) => {
                  const status = () => row().status;
                  return (
                    <View class="flex-col gap-[1px]">
                      <View class="flex-row items-center gap-[6px]">
                        <Text class="text-(--size-caption) font-mono text-subtle">
                          {row().kind === "condition" ? "condition" : "instruction"}
                        </Text>
                        <Text class="flex-1 text-(--size-label) text-ink">{row().label}</Text>
                        <Text class="text-(--size-caption) text-muted-foreground">
                          {status() ? dependencyStatusLabel(status()!) : "—"}
                        </Text>
                      </View>
                      <If when={row().detail}>
                        <Text class="text-(--size-caption) text-subtle">{row().detail ?? ""}</Text>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>

          <View class="flex-col gap-[3px]">
            <View class="flex-row items-center gap-[6px]">
              <SectionLabel text="ACCEPTANCE" />
              <Text
                testID="instruction-acceptance"
                class="flex-1 text-right text-(--size-caption) text-muted-foreground"
              >
                {acceptanceStateLabel(current().acceptanceState)}
              </Text>
            </View>
            <Each of={current().acceptanceCriteria} key={(criterion) => criterion.id}>
              {(criterion) => (
                <View class="flex-row items-start gap-[6px]">
                  <Text class="w-[82px] shrink-0 text-(--size-caption) font-mono text-subtle">
                    {criterion().id}
                  </Text>
                  <Text class="flex-1 text-(--size-label) leading-[1.5] text-ink">
                    {criterion().description}
                  </Text>
                </View>
              )}
            </Each>
            <If when={current().acceptanceCriteria.length === 0}>
              <Text class="text-(--size-caption) text-subtle">没有验收标准记录。</Text>
            </If>
          </View>

          <View class="flex-row items-center gap-[6px]">
            <SectionLabel text="ATTEMPTS" />
            <Text
              testID="instruction-attempts"
              class="flex-1 text-(--size-label) text-muted-foreground"
            >
              已用 {current().attempts} / {current().maxAttempts} · 剩余 {current().attemptsRemaining}
            </Text>
          </View>

          <If when={current().lastError}>
            <Text class="text-(--size-caption) text-danger leading-[1.5]">
              上次错误：{current().lastError ?? ""}
            </Text>
          </If>

          <If when={error()}>
            <Text testID="instruction-error" class="text-(--size-label) text-danger">
              {error() ?? ""}
            </Text>
          </If>

          <View class="flex-row items-center gap-[6px] pt-[2px]">
            <Text class="flex-1 text-(--size-caption) text-subtle">
              授权与验收由 fovead 记录，界面只做查看与取消。
            </Text>
            <If when={canCancel()}>
              <Press
                onPress={() => {
                  void cancel();
                }}
                disabled={busy()}
                testID="instruction-cancel"
                label="取消指令"
                class="h-[30px] px-[12px] border border-rule-soft"
              >
                <Text class="text-(--size-label) text-danger">
                  {busy() ? "取消中…" : "取消指令"}
                </Text>
              </Press>
            </If>
          </View>
        </View>
      </If>
    </Dialog>
  );
}
