import type {
  AcceptanceState,
  DependencyStateView,
  InstructionDependency,
  InstructionView,
} from "../../model";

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

export function statusTone(item: InstructionView): "plain" | "warn" | "danger" | "ok" {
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

export interface DependencyRow {
  kind: "condition" | "instruction";
  label: string;
  status: DependencyStateView["status"] | null;
  detail: string | null;
}

export function dependencyRows(item: InstructionView): DependencyRow[] {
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

export function toneDotClass(tone: AttentionReasonInfo["tone"]): string {
  if (tone === "danger") return "bg-danger";
  if (tone === "warn") return "bg-warn";
  return "bg-subtle";
}

export function toneTextClass(tone: AttentionReasonInfo["tone"]): string {
  if (tone === "danger") return "text-danger";
  if (tone === "warn") return "text-warn";
  return "text-subtle";
}
