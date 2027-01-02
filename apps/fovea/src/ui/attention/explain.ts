import { t } from "nsh/i18n";
import type { DependencyStateView, InstructionView } from "../../model";
import { acceptanceStateLabel } from "./format";

export type ExplainLane = "needsHuman" | "machine" | "settled";
export type ResponsibilityOwner = "human" | "machine" | "nobody";
export type EvidenceTone = "ok" | "warn" | "danger" | "muted";

export interface WhyNowExplanation {
  lane: ExplainLane;
  summary: string;
  detail: string | null;
}

export interface ResponsibilityExplanation {
  owner: ResponsibilityOwner;
  label: string;
}

export interface NextStep {
  action: string;
  label: string;
  tone: "primary" | "danger";
}

export interface EvidenceItem {
  id: "acceptance" | "attempts" | "dependencies";
  label: string;
  value: string;
  tone: EvidenceTone;
}

export interface AttentionExplanation {
  whyNow: WhyNowExplanation;
  responsibility: ResponsibilityExplanation;
  nextSteps: NextStep[];
  evidence: EvidenceItem[];
}

function isSettled(item: InstructionView): boolean {
  return item.status === "completed" || item.status === "failed" || item.status === "cancelled";
}

/** The queue lane this instruction currently belongs to. */
export function explainLane(item: InstructionView): ExplainLane {
  if (item.status === "needsHuman") return "needsHuman";
  if (isSettled(item)) return "settled";
  if (item.waitingOn === "human") return "needsHuman";
  return "machine";
}

function dependencyLabel(dep: DependencyStateView): string {
  if (dep.kind === "condition") return dep.key ?? t("attention.condition");
  return dep.instructionId ?? t("attention.upstreamDirective");
}

function whyNowSummary(item: InstructionView): string {
  if (item.status === "needsHuman") {
    if (item.reason === "permissionRequired") {
      const capability = item.neededCapability ?? item.requiredCapability;
      return capability
        ? t("attention.noPermissionWith", { capability })
        : t("attention.noPermission");
    }
    if (item.reason === "dependencyFailed") return t("attention.upstreamFailed");
    return t("attention.needsDecision");
  }
  if (item.status === "waitingMachine") {
    const pending = item.dependencyStates
      .filter((dep) => dep.status === "pending")
      .map(dependencyLabel);
    return pending.length > 0
      ? t("attention.waitingItems", { items: pending.join(", ") })
      : t("attention.waitingCondition");
  }
  if (item.status === "ready") {
    return item.reason === "retryPending" ? t("attention.retryPending") : t("attention.ready");
  }
  if (item.status === "running") {
    return item.attempts > 0
      ? t("attention.runningAttempt", { attempt: item.attempts, max: item.maxAttempts })
      : t("attention.runningLabel");
  }
  if (item.status === "completed") return t("status.doneLower");
  if (item.status === "failed") return t("status.failed");
  return t("status.cancelled");
}

function responsibilityFor(item: InstructionView): ResponsibilityExplanation {
  if (isSettled(item)) return { owner: "nobody", label: t("attention.settled") };
  if (item.waitingOn === "human" || item.status === "needsHuman") {
    return { owner: "human", label: t("attention.needsHumanLabel") };
  }
  if (
    item.waitingOn === "machine" ||
    item.status === "waitingMachine" ||
    item.status === "ready" ||
    item.status === "running"
  ) {
    return { owner: "machine", label: t("attention.machine") };
  }
  return { owner: "nobody", label: t("attention.settled") };
}

function actionLabel(action: string): string {
  if (action === "update") return t("common.edit");
  if (action === "cancel") return t("directive.cancel");
  if (action === "retry") return t("attention.retry");
  return action;
}

/** Only actions present in `availableActions` become next steps. */
function nextStepsFor(item: InstructionView): NextStep[] {
  const seen = new Set<string>();
  const steps: NextStep[] = [];
  for (const action of item.availableActions) {
    if (!action || seen.has(action)) continue;
    seen.add(action);
    steps.push({
      action,
      label: actionLabel(action),
      tone: action === "cancel" ? "danger" : "primary",
    });
  }
  return steps;
}

function acceptanceTone(item: InstructionView): EvidenceTone {
  if (item.acceptanceState === "passed") return "ok";
  if (item.acceptanceState === "failed") return "danger";
  if (item.acceptanceState === "stale") return "warn";
  return "muted";
}

function evidenceFor(item: InstructionView): EvidenceItem[] {
  const evidence: EvidenceItem[] = [
    {
      id: "acceptance",
      label: t("directive.criteria"),
      value: acceptanceStateLabel(item.acceptanceState),
      tone: acceptanceTone(item),
    },
    {
      id: "attempts",
      label: t("directive.attempts"),
      value: t("directive.attemptsUsed", {
        used: item.attempts,
        max: item.maxAttempts,
        remaining: item.attemptsRemaining,
      }),
      tone:
        item.attemptsRemaining === 0 && item.attempts >= item.maxAttempts && item.status !== "completed"
          ? "danger"
          : "muted",
    },
  ];

  if (item.dependencyStates.length > 0 || item.dependencies.length > 0) {
    const states = item.dependencyStates;
    const failed = states.filter((dep) => dep.status === "failed").length;
    const pending = states.filter((dep) => dep.status === "pending").length;
    if (failed > 0) {
      evidence.push({
        id: "dependencies",
        label: t("directive.condition"),
        value: t("attention.upstreamFailed"),
        tone: "danger",
      });
    } else if (pending > 0 || states.length === 0) {
      evidence.push({
        id: "dependencies",
        label: t("directive.condition"),
        value: t("attention.waitingCondition"),
        tone: "warn",
      });
    } else {
      evidence.push({
        id: "dependencies",
        label: t("directive.condition"),
        value: t("attention.criterionSatisfied"),
        tone: "ok",
      });
    }
  }

  return evidence;
}

/** Derives why-now, responsibility, next steps and evidence from one real instruction. */
export function explainInstruction(item: InstructionView): AttentionExplanation {
  return {
    whyNow: {
      lane: explainLane(item),
      summary: whyNowSummary(item),
      detail: item.detail ?? item.lastError,
    },
    responsibility: responsibilityFor(item),
    nextSteps: nextStepsFor(item),
    evidence: evidenceFor(item),
  };
}

/** Compact waiting duration derived from the real createdAt timestamp. */
export function waitingAge(createdAt: number, now: number): string | null {
  if (!Number.isFinite(createdAt) || !Number.isFinite(now)) return null;
  const minutes = Math.floor((now - createdAt) / 60000);
  if (!Number.isFinite(minutes) || minutes < 1) return null;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
