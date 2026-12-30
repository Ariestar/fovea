import { effect, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Dot, IconButton, Press } from "../atoms";
import { branchTransition, enterMotion, transitionStyle } from "../motion";
import {
  acceptanceStateLabel,
  attentionReason,
  dependencyRows,
  dependencyStatusLabel,
  instructionStatusLabel,
  statusTone,
  toneTextClass,
} from "./format";
import { waitingAge } from "./explain";
import { explainInstruction } from "./explain";
import type { EvidenceTone } from "./explain";
import type { InstructionView } from "../../model";
import type { FoveaStore } from "../../store";

function SectionLabel(props: { text: string }) {
  return <Text class="text-(--size-caption) font-medium text-subtle">{props.text}</Text>;
}

function evidenceToneClass(tone: EvidenceTone): string {
  if (tone === "danger") return "text-danger";
  if (tone === "warn") return "text-warn";
  if (tone === "ok") return "text-ink";
  return "text-subtle";
}

/**
 * Full-card details of one directive. It shares the sidebar row's border key
 * in the same native layer; only real `availableActions` become buttons.
 */
export function InstructionDetailDialog(props: {
  store: FoveaStore;
  instructionId: string;
  onClose: () => void;
}) {
  const store = props.store;
  const detailMotion = enterMotion("fromLeft", "emphasized", { distance: 28, scale: 0.94 });
  const busy = signal(false);
  const error = signal<string | null>(null);
  const item = () => store.findInstruction(props.instructionId);
  const current = () => item() as InstructionView;
  const info = () => attentionReason(current());
  effect(() => {
    props.instructionId;
    void store.loadAttentionReceipts();
    void store.loadAttentionDeadlines();
    void store.loadAttentionLeases();
  });
  const waiting = () => waitingAge(current().createdAt, Date.now());
  const canCancel = () => current().availableActions.includes("cancel");
  const rows = () => dependencyRows(current());
  const receipts = () => store.attentionReceipts().filter((item) => item.instructionId === props.instructionId);
  const deadline = () => store.attentionDeadlines()[props.instructionId] ?? null;
  const lease = () => store.attentionLeases()[props.instructionId] ?? null;
  const explanation = () => explainInstruction(current());
  const nextStepsText = () =>
    explanation().nextSteps.map((step) => step.label).join(" · ") || "—";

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
    <View
      testID="instruction-detail-page"
      sharedBounds={reduceMotion() ? undefined : `attention:${props.instructionId}`}
      sharedResize="clip"
      sharedTransition={branchTransition.enter}
      class="flex-1 min-h-0 bg-background"
      style={transitionStyle("background-color", "normal")}
    >
      <If
        when={item()}
        else={
          <View class="flex-1 items-center justify-center px-[24px]">
            <Text class="text-(--size-body) text-muted-foreground">{t("directive.gone")}</Text>
            <Press
              onPress={props.onClose}
              testID="instruction-close"
              label={t("directive.back")}
              class="mt-[12px] h-[32px] px-[12px]"
            >
              <Text class="text-(--size-label) text-ink">{t("directive.back")}</Text>
            </Press>
          </View>
        }
      >
        <Scroll class="flex-1 min-h-0" contentClass="items-center px-[20px] py-[24px]">
          <View
            class="w-full max-w-[680px] self-center flex-col gap-[20px] rounded-(--radius-panel) border border-rule-soft bg-card px-[20px] pt-[20px] pb-[24px] shadow-sm"
            style={{
              ...detailMotion.style,
              transformOrigin: "0% 0%",
              ...transitionStyle("background-color, border-color", "normal"),
            }}
          >
            <View class="flex-row items-center gap-[8px] border-b border-rule-soft pb-[12px]">
              <IconButton mark="←" onPress={props.onClose} testID="instruction-close" label={t("directive.back")} />
              <Text class="text-(--size-body) font-semibold text-ink">{t("attention.directive")}</Text>
            </View>

            <View class="flex-row items-start gap-[10px]">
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
                class="mt-[10px]"
              />
              <Text
                testID="instruction-detail-title"
                class="flex-1 min-w-0 text-(--size-heading) font-semibold tracking-[-0.025em] leading-[1.25] text-ink"
                style={{ numberOfLines: 3 }}
              >
                {current().title}
              </Text>
            </View>

            <View class="flex-row items-center gap-[8px]">
              <Badge text={instructionStatusLabel(current())} tone={statusTone(current())} />
              <Text
                testID="instruction-detail-reason"
                class={`flex-1 text-(--size-label) ${toneTextClass(info().tone)}`}
                style={{ numberOfLines: 2 }}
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
              <View class="flex-col gap-[6px] border-t border-rule-soft pt-[18px]">
                <SectionLabel text={t("directive.details")} />
                <Text class="text-(--size-label) leading-[1.65] text-muted-foreground">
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
              <View class="flex-row items-center gap-[8px] border-t border-rule-soft pt-[18px]">
                <Text class="text-(--size-caption) font-medium text-subtle">{t("directive.requiredCapability")}</Text>
                <Text
                  testID="instruction-capability"
                  class="flex-1 text-(--size-label) font-mono text-muted-foreground"
                >
                  {current().neededCapability ?? current().requiredCapability ?? ""}
                </Text>
              </View>
            </If>

            <If when={rows().length > 0}>
              <View class="flex-col gap-[8px] border-t border-rule-soft pt-[18px]">
                <SectionLabel text={t("directive.condition")} />
                <Each of={rows()} key="index">
                  {(row) => {
                    const status = () => row().status;
                    return (
                      <View class="flex-col gap-[2px]">
                        <View class="flex-row items-center gap-[8px]">
                          <Text class="text-(--size-caption) text-subtle">
                            {row().kind === "condition" ? t("directive.conditionKind") : t("directive.instructionKind")}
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

            <View testID="instruction-explain" class="flex-col gap-[8px] border-t border-rule-soft pt-[18px]">
              <View class="flex-row items-start gap-[8px]">
                <Text class="w-[14px] shrink-0 text-(--size-caption) text-subtle">?</Text>
                <Text
                  testID="instruction-explain-why"
                  class={`flex-1 text-(--size-label) ${toneTextClass(info().tone)}`}
                >
                  {explanation().whyNow.summary}
                  {waiting() ? ` · ${waiting()}` : ""}
                </Text>
              </View>
              <View class="flex-row items-center gap-[8px]">
                <Text class="w-[14px] shrink-0 text-(--size-caption) text-subtle">→</Text>
                <Text
                  testID="instruction-explain-responsibility"
                  class="flex-1 text-(--size-label) text-muted-foreground"
                >
                  {explanation().responsibility.label}
                </Text>
              </View>
              <View class="flex-row items-start gap-[8px]">
                <Text class="w-[14px] shrink-0 text-(--size-caption) text-subtle">▸</Text>
                <Text
                  testID="instruction-explain-next"
                  class="flex-1 text-(--size-label) text-muted-foreground"
                >
                  {nextStepsText()}
                </Text>
              </View>
              <View class="flex-row items-start gap-[8px]">
                <Text class="w-[14px] shrink-0 text-(--size-caption) text-subtle">≡</Text>
                <View class="flex-1 flex-col gap-[2px]">
                  <Each of={explanation().evidence} key={(entry) => entry.id}>
                    {(entry) => (
                      <Text
                        testID={`instruction-explain-evidence-${entry().id}`}
                        class={`text-(--size-caption) leading-[1.5] ${evidenceToneClass(entry().tone)}`}
                      >
                        {entry().label}: {entry().value}
                      </Text>
                    )}
                  </Each>
                </View>
              </View>
              <If when={deadline() || lease()}>
                <Text testID="instruction-deadline" class="text-(--size-caption) text-subtle">
                  {deadline() ? `Deadline ${new Date(deadline()!).toISOString()}` : ""}
                  {deadline() && lease() ? " · " : ""}
                  {lease() ? `Lease ${lease()!.clientId}` : ""}
                </Text>
              </If>
              <View class="flex-row items-center gap-[6px]">
                <If when={!lease() || lease()?.clientId === store.attentionClientId}>
                  <Press
                    testID="instruction-lease-acquire"
                    label="Acquire lease"
                    onPress={() => void store.acquireAttentionLease(props.instructionId)}
                    class="h-[24px] px-[7px] rounded-(--radius-control) border border-rule-soft bg-surface"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">Acquire lease</Text>
                  </Press>
                </If>
                <If when={lease()?.clientId === store.attentionClientId}>
                  <Press
                    testID="instruction-lease-release"
                    label="Release lease"
                    onPress={() => void store.releaseAttentionLease(props.instructionId)}
                    class="h-[24px] px-[7px] rounded-(--radius-control) border border-rule-soft bg-surface"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">Release lease</Text>
                  </Press>
                </If>
              </View>
              <If when={receipts().length > 0}>
                <Text testID="instruction-receipts" class="text-(--size-caption) text-subtle">
                  {t("attention.receipts")}: {receipts().map((receipt) => `${receipt.action} v${receipt.version}`).join(" · ")}
                </Text>
              </If>
            </View>

            <View class="flex-col gap-[8px] border-t border-rule-soft pt-[18px]">
              <View class="flex-row items-center gap-[8px]">
                <SectionLabel text={t("directive.criteria")} />
                <Text
                  testID="instruction-acceptance"
                  class="flex-1 text-right text-(--size-caption) text-muted-foreground"
                >
                  {acceptanceStateLabel(current().acceptanceState)}
                </Text>
              </View>
              <Each of={current().acceptanceCriteria} key={(criterion) => criterion.id}>
                {(criterion) => (
                  <View class="flex-row items-start gap-[10px] py-[2px]">
                    <Text class="w-[92px] shrink-0 text-(--size-caption) font-mono text-subtle">
                      {criterion().id}
                    </Text>
                    <Text class="flex-1 text-(--size-label) leading-[1.55] text-ink">
                      {criterion().description}
                    </Text>
                  </View>
                )}
              </Each>
              <If when={current().acceptanceCriteria.length === 0}>
                <Text class="text-(--size-caption) text-subtle">{t("directive.noCriteria")}</Text>
              </If>
            </View>

            <View class="flex-row items-center gap-[8px] border-t border-rule-soft pt-[18px]">
              <SectionLabel text={t("directive.attempts")} />
              <Text
                testID="instruction-attempts"
                class="flex-1 text-(--size-label) text-muted-foreground"
              >
                {t("directive.attemptsUsed", { used: current().attempts, max: current().maxAttempts, remaining: current().attemptsRemaining })}
              </Text>
            </View>

            <If when={current().lastError}>
              <Text class="text-(--size-caption) text-danger leading-[1.5]">
                {t("directive.lastError", { error: current().lastError ?? "" })}
              </Text>
            </If>

            <If when={error()}>
              <Text testID="instruction-error" class="text-(--size-label) text-danger">
                {error() ?? ""}
              </Text>
            </If>

            <View class="flex-row items-center gap-[12px] border-t border-rule-soft pt-[18px]">
              <View class="flex-1" />
              <If when={canCancel()}>
                <Press
                  onPress={() => {
                    void cancel();
                  }}
                  disabled={busy()}
                  testID="instruction-cancel"
                  label={t("directive.cancel")}
                  class="h-[32px] px-[14px] rounded-(--radius-control) border border-rule-soft"
                >
                  <Text class="text-(--size-label) text-danger">
                    {busy() ? t("directive.cancelling") : t("directive.cancel")}
                  </Text>
                </Press>
              </If>
            </View>
          </View>
        </Scroll>
      </If>
    </View>
  );
}
