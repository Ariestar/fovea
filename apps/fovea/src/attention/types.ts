import type { AttentionHorizon, ChatMessage, InstructionView, PersistedRun, RunDigest } from "../model";

export type AttentionSourceKind = "instruction" | "permission" | "run" | "directive";

export interface AttentionPermission {
  workspaceId: string;
  conversationId: string;
  runId: string;
  requestId: string;
  conversationTitle: string;
  title: string;
  agentName: string;
}

export type EvidenceState = "verified" | "incomplete" | "failed" | "unknown";

export interface EvidenceItem {
  id: string;
  label: string;
  state: "passed" | "failed" | "missing" | "stale";
  source: "acceptance" | "tool" | "patch";
}

export interface EvidenceSummary {
  state: EvidenceState;
  verified: number;
  failed: number;
  missing: number;
  stale: number;
  total: number;
  sources: EvidenceItem[];
}

export interface InterventionEffects {
  /** Active work that can start as soon as this decision is handled. */
  directlyUnblocks: string[];
  /** Transitive dependents beyond direct dependents. */
  downstreamAffected: string[];
  blockedWaiters: number;
  deadlineAt: number | null;
  slackMs: number | null;
  missingEvidence: string[];
  risk: number;
}

export type AttentionExplanationKey =
  | "permissionBlocksRun"
  | "unblocks"
  | "dependencyFailed"
  | "capability"
  | "deadlineOverdue"
  | "deadlineSoon"
  | "horizonDeadline"
  | "evidenceFailed"
  | "evidenceIncomplete"
  | "evidenceUnknown"
  | "evidenceVerified"
  | "runResult"
  | "needsDecision";

export interface AttentionPriority {
  value: number;
  costSeconds: number;
  ratio: number;
  bucket: number;
  factors: {
    base: number;
    blocking: number;
    downstream: number;
    deadline: number;
    horizon: number;
    risk: number;
    evidence: number;
    preference: number;
  };
  explanationKey: AttentionExplanationKey;
  explanationParams: Record<string, string | number>;
}

/** A decision or completed result shown in the left attention queue. */
export interface AttentionEntry {
  /** Stable identity for tests and list keys. */
  id: string;
  /** Versioned preference key: a changed condition or result becomes a fresh entry. */
  versionKey: string;
  kind: "decision" | "result";
  sourceKind: AttentionSourceKind;
  instructionId?: string;
  permission?: AttentionPermission;
  conversationId?: string;
  messageId?: string | null;
  title: string;
  context: string;
  summary?: string;
  reason: string;
  deadline: number;
  updatedAt: number;
  count?: number;
  readKeys?: string[];
  decisionKey?: string;
  children?: AttentionEntry[];
  recent?: boolean;
  evidence?: EvidenceSummary;
  effects?: InterventionEffects;
  priority?: AttentionPriority;
}

export interface PermissionEntry {
  requestId: string;
  conversationTitle: string;
  title: string;
  workspaceId?: string;
  conversationId?: string;
  runId?: string;
  agentName?: string;
}

export type Outcome = RunDigest &
  Pick<PersistedRun, "status"> &
  Partial<Pick<PersistedRun, "createdAt" | "error" | "tools" | "plan">>;

export interface RunOutcomeInput {
  conversationId: string;
  conversationTitle: string;
  projectName: string | null;
  agentNames: Record<string, string>;
  messages: ChatMessage[];
  runs: Outcome[];
}

export type HorizonPhase = "present" | "away" | "returned";

export interface ReentrySummary {
  since: string;
  until: string;
  intent: string | null;
  conversations: number;
  completed: number;
  recentRows: number;
  pendingDecisions: number;
  pausedQueue: number;
  running: number;
  latest: AttentionEntry | null;
}

export interface AttentionBudgetResult {
  limitSeconds: number;
  usedSeconds: number;
  selectedIds: string[];
  skippedIds: string[];
}

export interface AttentionModelInput {
  now: number;
  workspaceId?: string;
  needsHuman: InstructionView[];
  machine?: InstructionView[];
  permissions: PermissionEntry[];
  settled: InstructionView[];
  runs?: RunOutcomeInput[];
  deadlines: Record<string, number>;
  deferred: Record<string, number>;
  read: string[];
  horizon?: AttentionHorizon | null;
  pausedQueue?: number;
  running?: number;
  budgetSeconds?: number;
  history?: AttentionHistoryData;
  previousOrder?: string[];
}

export interface AttentionModelResult {
  decisions: AttentionEntry[];
  results: AttentionEntry[];
  deferred: AttentionEntry[];
  totalDecisions: number;
  totalResults: number;
  phase: HorizonPhase;
  reentry: ReentrySummary | null;
  budget: AttentionBudgetResult;
  order: string[];
}

export interface AttentionHistoryBucket {
  handled: number;
  deferred: number;
  seconds: number;
  samples: number;
}

export interface AttentionHistoryData {
  version: 1;
  buckets: Record<string, AttentionHistoryBucket>;
}

export type AttentionHistoryAction = "read" | "open" | "decide" | "defer";
