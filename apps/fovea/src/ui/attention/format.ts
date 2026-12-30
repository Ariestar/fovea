import { t } from "nsh/i18n";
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
  if (dep.kind === "condition") return dep.key ?? t("attention.condition");
  return dep.instructionId ?? t("attention.upstreamDirective");
}

/** Human-readable reason and next step; never invents backend facts. */
export function attentionReason(item: InstructionView): AttentionReasonInfo {
  if (item.status === "needsHuman") {
    if (item.reason === "permissionRequired") {
      const capability = item.neededCapability ?? item.requiredCapability;
      return {
        label: capability ? t("attention.noPermissionWith", { capability: capability ?? "" }) : t("attention.noPermission"),
        hint: capability
          ? t("attention.permissionHint", { capability: capability ?? "" })
          : t("attention.permissionHintPlain"),
        tone: "warn",
      };
    }
    if (item.reason === "dependencyFailed") {
      return {
        label: t("attention.upstreamFailed"),
        hint: item.detail ?? t("attention.upstreamHint"),
        tone: "danger",
      };
    }
    return { label: t("attention.needsDecision"), hint: item.detail, tone: "warn" };
  }
  if (item.status === "waitingMachine") {
    const pending = item.dependencyStates
      .filter((dep) => dep.status === "pending")
      .map(dependencyKey);
    return {
      label: pending.length > 0 ? t("attention.waitingItems", { items: pending.join(", ") }) : t("attention.waitingCondition"),
      hint: null,
      tone: "muted",
    };
  }
  if (item.status === "ready") {
    return {
      label: item.reason === "retryPending" ? t("attention.retryPending") : t("attention.ready"),
      hint: item.reason === "retryPending" ? item.detail ?? item.lastError : null,
      tone: "muted",
    };
  }
  if (item.status === "running") {
    return {
      label:
        item.attempts > 0
          ? t("attention.runningAttempt", { attempt: item.attempts, max: item.maxAttempts })
          : t("attention.runningLabel"),
      hint: null,
      tone: "muted",
    };
  }
  if (item.status === "completed") return { label: t("status.doneLower"), hint: null, tone: "muted" };
  if (item.status === "failed") {
    return { label: t("status.failed"), hint: item.detail ?? item.lastError, tone: "muted" };
  }
  return { label: t("status.cancelled"), hint: item.detail, tone: "muted" };
}

export function instructionStatusLabel(item: InstructionView): string {
  switch (item.status) {
    case "waitingMachine":
      return t("attention.waitingCondition");
    case "needsHuman":
      return t("attention.needsHumanLabel");
    case "ready":
      return t("attention.ready");
    case "running":
      return t("attention.runningLabel");
    case "completed":
      return t("status.doneLower");
    case "failed":
      return t("status.failed");
    case "cancelled":
      return t("status.cancelled");
  }
}

export function statusTone(item: InstructionView): "plain" | "warn" | "danger" | "ok" {
  if (item.status === "needsHuman") return item.reason === "dependencyFailed" ? "danger" : "warn";
  if (item.status === "failed") return "danger";
  if (item.status === "completed") return "ok";
  return "plain";
}

export function dependencyStatusLabel(status: DependencyStateView["status"]): string {
  if (status === "satisfied") return t("attention.criterionSatisfied");
  if (status === "failed") return t("status.failed");
  return t("attention.criterionWaiting");
}

export function acceptanceStateLabel(state: AcceptanceState): string {
  if (state === "passed") return t("attention.passed");
  if (state === "failed") return t("attention.notPassed");
  if (state === "stale") return t("attention.stale");
  return t("attention.unchecked");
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
