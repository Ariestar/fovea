import { effect, signal, Text, View } from "nsh";
import { Collapsible, Dialog, Input } from "nsh/base";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { animateLayout, motionSpring, transitionStyle } from "./motion";
import { criteriaFromLines } from "../model";
import type {
  AcceptanceState,
  DependencyStateView,
  InstructionDependency,
  InstructionView,
} from "../model";
import type { FoveaStore } from "../store";

const DIALOG =
  "w-[92%] m-auto shrink rounded-(--radius-panel) border border-rule bg-card p-[14px] gap-[10px]";
const FIELD =
  "h-[34px] px-[9px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-label) text-ink";
const AREA =
  "w-full px-[9px] py-[7px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-label) leading-[1.6] text-ink";
const ACTION = "h-[30px] px-[10px]";

export interface AttentionReasonInfo {
  label: string;
  hint: string | null;
  tone: "danger" | "warn" | "muted";
}

function dependencyKey(
  dep: Pick<InstructionDependency | DependencyStateView, "kind" | "key" | "instructionId">,
): string {
  if (dep.kind === "condition") return dep.key ?? "条件";
  return dep.instructionId ?? "上游指令";
}

/** Human-readable reason and next step; never invents backend facts. */
export function attentionReason(item: InstructionView): AttentionReasonInfo {
  if (item.status === "needsHuman") {
    if (item.reason === "permissionRequired") {
      const capability = item.neededCapability ?? item.requiredCapability;
      return {
        label: capability ? `缺少权限 · ${capability}` : "缺少权限",
        hint: capability
          ? `需要宿主授予 ${capability} 后才能执行，界面不能代授`
          : "需要宿主授予所需能力后才能执行",
        tone: "warn",
      };
    }
    if (item.reason === "dependencyFailed") {
      return {
        label: "上游失败",
        hint: item.detail ?? "上游条件或指令未完成，需要修改条件或取消指令",
        tone: "danger",
      };
    }
    return { label: "需要你的决定", hint: item.detail, tone: "warn" };
  }
  if (item.status === "waitingMachine") {
    const pending = item.dependencyStates
      .filter((dep) => dep.status === "pending")
      .map(dependencyKey);
    return {
      label: pending.length > 0 ? `等待 · ${pending.join("、")}` : "等待条件",
      hint: null,
      tone: "muted",
    };
  }
  if (item.status === "ready") {
    return {
      label: item.reason === "retryPending" ? "等待重试" : "就绪",
      hint: item.reason === "retryPending" ? item.detail ?? item.lastError : null,
      tone: "muted",
    };
  }
  if (item.status === "running") {
    return {
      label:
        item.attempts > 0
          ? `运行中 · 第 ${item.attempts}/${item.maxAttempts} 次尝试`
          : "运行中",
      hint: null,
      tone: "muted",
    };
  }
  if (item.status === "completed") return { label: "已完成", hint: null, tone: "muted" };
  if (item.status === "failed") {
    return { label: "失败", hint: item.detail ?? item.lastError, tone: "muted" };
  }
  return { label: "已取消", hint: item.detail, tone: "muted" };
}

export function instructionStatusLabel(item: InstructionView): string {
  switch (item.status) {
    case "waitingMachine":
      return "等待条件";
    case "needsHuman":
      return "需要人";
    case "ready":
      return "就绪";
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
  }
}

function statusTone(item: InstructionView): "plain" | "warn" | "danger" | "ok" {
  if (item.status === "needsHuman") return item.reason === "dependencyFailed" ? "danger" : "warn";
  if (item.status === "failed") return "danger";
  if (item.status === "completed") return "ok";
  return "plain";
}

export function dependencyStatusLabel(status: DependencyStateView["status"]): string {
  if (status === "satisfied") return "已满足";
  if (status === "failed") return "失败";
  return "等待";
}

export function acceptanceStateLabel(state: AcceptanceState): string {
  if (state === "passed") return "已通过";
  if (state === "failed") return "未通过";
  if (state === "stale") return "已过期";
  return "未验收";
}

interface DependencyRow {
  kind: "condition" | "instruction";
  label: string;
  status: DependencyStateView["status"] | null;
  detail: string | null;
}

function dependencyRows(item: InstructionView): DependencyRow[] {
  if (item.dependencyStates.length > 0) {
    return item.dependencyStates.map((dep) => ({
      kind: dep.kind,
      label: dependencyKey(dep),
      status: dep.status,
      detail: dep.detail,
    }));
  }
  return item.dependencies.map((dep) => ({
    kind: dep.kind,
    label: dependencyKey(dep),
    status: null,
    detail: null,
  }));
}

function toneDotClass(tone: AttentionReasonInfo["tone"]): string {
  if (tone === "danger") return "bg-danger";
  if (tone === "warn") return "bg-warn";
  return "bg-subtle";
}

function toneTextClass(tone: AttentionReasonInfo["tone"]): string {
  if (tone === "danger") return "text-danger";
  if (tone === "warn") return "text-warn";
  return "text-subtle";
}

/**
 * Prototype-style "Now / Attention" queue. Hidden when there is nothing real
 * to show; needsHuman rows are loud, machine rows quiet, settled folded.
 */
export function AttentionQueue(props: {
  store: FoveaStore;
  onOpenInstruction: (instructionId: string) => void;
}) {
  const store = props.store;
  const settledOpen = signal(false);
  effect(() => {
    store.homeId();
    settledOpen.set(false);
  });
  const snapshot = () => store.attention();
  const needs = () => snapshot()?.needsHuman ?? [];
  const machine = () => snapshot()?.machine ?? [];
  const settled = () => snapshot()?.settled ?? [];
  const total = () => needs().length + machine().length + settled().length;
  const active = () => needs().length + machine().length;
  const error = () => store.attentionError();
  const retry = () => {
    void store.refreshAttention();
  };

  return (
    <View class="flex-col gap-[6px]">
      <If when={total() > 0}>
        <View
          testID="attention-queue"
          class="flex-col gap-[2px] rounded-(--radius-panel) border border-rule-soft bg-card p-[8px]"
          style={transitionStyle("background-color, border-color", "normal")}
        >
          <View class="flex-row items-center gap-[6px] px-[4px] pb-[4px]">
            <Text class="flex-1 text-(--size-caption) font-mono font-semibold tracking-[0.08em] text-subtle">
              ATTENTION
            </Text>
            <If when={active() > 0}>
              <View testID="attention-count" class="rounded-full bg-warn-bg px-[5px]">
                <Text class="text-(--size-caption) font-mono font-semibold text-warn">
                  {String(active())}
                </Text>
              </View>
            </If>
          </View>

          <If when={needs().length > 0}>
            <View testID="attention-needs" class="flex-col gap-[2px]">
              <Text class="px-[4px] text-(--size-caption) font-mono text-warn">
                Needs you · {String(needs().length)}
              </Text>
              <Each of={needs()} key={(item) => item.id}>
                {(item) => (
                  <AttentionItemRow
                    item={item}
                    needsHuman
                    onPress={() => props.onOpenInstruction(item().id)}
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={machine().length > 0}>
            <View testID="attention-machine" class="flex-col gap-[2px]">
              <Text class="px-[4px] text-(--size-caption) font-mono text-subtle">
                Quietly running · {String(machine().length)}
              </Text>
              <Each of={machine()} key={(item) => item.id}>
                {(item) => (
                  <AttentionItemRow
                    item={item}
                    needsHuman={false}
                    onPress={() => props.onOpenInstruction(item().id)}
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={settled().length > 0}>
            <Collapsible
              open={settledOpen()}
              reveal
              revealSpring={motionSpring("reveal")}
              content={
                <View testID="attention-settled" class="flex-col gap-[2px] pt-[2px]">
                  <Each of={settled()} key={(item) => item.id}>
                    {(item) => (
                      <AttentionItemRow
                        item={item}
                        needsHuman={false}
                        onPress={() => props.onOpenInstruction(item().id)}
                      />
                    )}
                  </Each>
                </View>
              }
            >
              <Press
                testID="attention-settled-toggle"
                expanded={settledOpen()}
                onPress={() => {
                  animateLayout("fast");
                  settledOpen.set(!settledOpen());
                }}
                label="Settled"
                class="h-[28px] px-[6px] gap-[7px] justify-start"
              >
                <Glyph
                  mark="›"
                  style={{ transform: settledOpen() ? "rotate(90deg)" : "rotate(0deg)" }}
                />
                <Text class="flex-1 text-(--size-caption) text-muted-foreground">Settled</Text>
                <Text class="text-(--size-caption) font-mono text-subtle">
                  {String(settled().length)}
                </Text>
              </Press>
            </Collapsible>
          </If>

          <If when={error()}>
            <View class="flex-row items-center gap-[6px] px-[4px] pt-[2px]">
              <Text
                testID="attention-error"
                class="flex-1 text-(--size-caption) text-subtle"
                style={{ numberOfLines: 2 }}
              >
                Attention 暂不可用：{error() ?? ""}
              </Text>
              <Press onPress={retry} label="重试加载 Attention" class="h-[22px] px-[5px]">
                <Text class="text-(--size-caption) text-muted-foreground">重试</Text>
              </Press>
            </View>
          </If>
        </View>
      </If>

      <If when={total() === 0 && error()}>
        <View class="flex-row items-center gap-[6px] px-[6px]">
          <Text
            testID="attention-error"
            class="flex-1 text-(--size-caption) text-subtle"
            style={{ numberOfLines: 2 }}
          >
            Attention 暂不可用：{error() ?? ""}
          </Text>
          <Press onPress={retry} label="重试加载 Attention" class="h-[22px] px-[5px]">
            <Text class="text-(--size-caption) text-muted-foreground">重试</Text>
          </Press>
        </View>
      </If>
    </View>
  );
}

function AttentionItemRow(props: {
  item: () => InstructionView;
  needsHuman: boolean;
  onPress: () => void;
}) {
  const info = () => attentionReason(props.item());
  const tint = () =>
    props.needsHuman ? (info().tone === "danger" ? "bg-danger-bg" : "bg-warn-bg") : "";
  return (
    <View
      class={`rounded-(--radius-control) ${tint()}`}
      style={transitionStyle("background-color", "fast")}
    >
      <Press
        testID={`attention-item-${props.item().id}`}
        label={`指令：${props.item().title}`}
        onPress={props.onPress}
        class="flex-row items-start gap-[7px] px-[6px] py-[6px] justify-start rounded-(--radius-control) hover:bg-hover/60"
      >
        <View
          class={`mt-[5px] w-[6px] h-[6px] rounded-full shrink-0 ${toneDotClass(info().tone)}`}
        />
        <View class="flex-1 min-w-0 flex-col gap-[1px]">
          <Text
            class={`text-(--size-label) ${
              props.needsHuman ? "text-ink font-medium" : "text-muted-foreground"
            }`}
            style={{ numberOfLines: 2 }}
          >
            {props.item().title}
          </Text>
          <Text
            testID={`attention-reason-${props.item().id}`}
            class={`text-(--size-caption) ${toneTextClass(info().tone)}`}
            style={{ numberOfLines: 1 }}
          >
            {info().label}
          </Text>
          <If when={info().hint}>
            <Text
              testID={`attention-hint-${props.item().id}`}
              class="text-(--size-caption) text-muted-foreground"
              style={{ numberOfLines: 2 }}
            >
              {info().hint ?? ""}
            </Text>
          </If>
        </View>
        <Glyph mark="›" class="mt-[4px]" />
      </Press>
    </View>
  );
}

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
      class={`${DIALOG} max-w-[520px] max-h-[82%]`}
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
                {(row) => (
                  <View class="flex-col gap-[1px]">
                    <View class="flex-row items-center gap-[6px]">
                      <Text class="text-(--size-caption) font-mono text-subtle">
                        {row().kind === "condition" ? "condition" : "instruction"}
                      </Text>
                      <Text class="flex-1 text-(--size-label) text-ink">{row().label}</Text>
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {row().status ? dependencyStatusLabel(row().status as DependencyStateView["status"]) : "—"}
                      </Text>
                    </View>
                    <If when={row().detail}>
                      <Text class="text-(--size-caption) text-subtle">{row().detail ?? ""}</Text>
                    </If>
                  </View>
                )}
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

function Labeled(props: { label: string; children?: import("nsh").JSX.Element }) {
  return (
    <View class="flex-col gap-[4px]">
      <Text class="text-(--size-caption) font-mono text-subtle">{props.label}</Text>
      {props.children}
    </View>
  );
}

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
      class={`${DIALOG} max-w-[540px] max-h-[84%]`}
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
          value={title()}
          onChange={(event) => title.set(event.value)}
          placeholder="Update docs after PR merges"
          autoFocus
          onSubmit={() => {
            void submit();
          }}
          class={FIELD}
        />
      </Labeled>

      <Labeled label="CONDITION">
        <Input
          testID="directive-condition"
          value={condition()}
          onChange={(event) => condition.set(event.value)}
          placeholder="例如 pr-42（可留空）"
          autoCapitalize="none"
          autoCorrect={false}
          class={FIELD}
        />
      </Labeled>
      <Text class="text-(--size-caption) text-muted-foreground">
        条件满足前安静等待；对应 dependencies [{`{"kind":"condition","key"}`}]。
      </Text>

      <Labeled label="ACCEPTANCE CRITERIA">
        <Input
          testID="directive-criteria"
          value={criteria()}
          onChange={(event) => criteria.set(event.value)}
          placeholder="每行一条，例如 docs build passes"
          multiline
          submitBehavior="newline"
          class={`${AREA} min-h-[64px] max-h-[120px]`}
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
              value={capability()}
              onChange={(event) => capability.set(event.value)}
              placeholder="可选，如 doc.update"
              autoCapitalize="none"
              autoCorrect={false}
              class={FIELD}
            />
          </Labeled>
        </View>
        <View class="w-[118px]">
          <Labeled label="MAX ATTEMPTS">
            <Input
              testID="directive-attempts"
              value={attempts()}
              onChange={(event) => attempts.set(event.value)}
              placeholder="1"
              class={FIELD}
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
        <Press onPress={props.onClose} label="取消" class={ACTION}>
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
