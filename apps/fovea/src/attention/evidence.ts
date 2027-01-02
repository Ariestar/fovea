import type { InstructionView, ToolCall } from "../model";
import type { EvidenceItem, EvidenceState, EvidenceSummary } from "./types";

function summarize(items: EvidenceItem[], total: number): EvidenceSummary {
  const verified = items.filter((item) => item.state === "passed").length;
  const failed = items.filter((item) => item.state === "failed").length;
  const stale = items.filter((item) => item.state === "stale").length;
  const missing = Math.max(0, total - items.length) + items.filter((item) => item.state === "missing").length;
  const state: EvidenceState = failed > 0
    ? "failed"
    : missing > 0 || stale > 0
      ? "incomplete"
      : total > 0
        ? "verified"
        : "unknown";
  return { state, verified, failed, missing, stale, total, sources: items };
}

/** Derives criterion-level evidence from the version-bound acceptance record. */
export function deriveInstructionEvidence(item: InstructionView): EvidenceSummary {
  const criteria = item.acceptanceCriteria;
  if (criteria.length === 0) {
    return { state: "unknown", verified: 0, failed: 0, missing: 0, stale: 0, total: 0, sources: [] };
  }
  const latest = item.latestAcceptance;
  const stale =
    item.acceptanceState === "stale" ||
    (latest !== null &&
      (latest.specVersion !== item.specVersion ||
        (item.outputArtifact !== null &&
          (latest.artifactId !== item.outputArtifact.artifactId ||
            latest.version !== item.outputArtifact.version ||
            latest.digest !== item.outputArtifact.digest))));
  const sources: EvidenceItem[] = criteria.map((criterion) => {
    const verdict = latest?.results.find((result) => result.criterionId === criterion.id);
    let state: EvidenceItem["state"];
    if (latest === null) state = "missing";
    else if (stale) state = "stale";
    else if (verdict) state = verdict.passed ? "passed" : "failed";
    else state = "failed";
    return {
      id: criterion.id,
      label: criterion.description,
      state,
      source: "acceptance",
    };
  });
  return summarize(sources, criteria.length);
}

function toolStatus(tool: ToolCall): "failed" | "passed" | "missing" {
  const status = (tool.status ?? "").toLowerCase();
  if (status === "failed" || status === "error") return "failed";
  if (status === "completed" || status === "done") return "passed";
  return "missing";
}

export interface RunEvidenceInput {
  tools?: ToolCall[] | null;
  evidence?: { total: number; completed: number; failed: number; hasPatch: boolean } | null;
}

/** Summarizes observed tool/run evidence; it never claims semantic test coverage. */
export function deriveRunEvidence(run: RunEvidenceInput | null | undefined): EvidenceSummary {
  if (!run) {
    return { state: "unknown", verified: 0, failed: 0, missing: 0, stale: 0, total: 0, sources: [] };
  }
  const tools = run.tools ?? [];
  const total = run.evidence?.total ?? tools.length;
  const failed = run.evidence?.failed ?? tools.filter((tool) => toolStatus(tool) === "failed").length;
  const completed = run.evidence?.completed ?? tools.filter((tool) => toolStatus(tool) === "passed").length;
  const hasPatch = run.evidence?.hasPatch ?? false;
  const sources: EvidenceItem[] = [];
  if (total > 0) {
    for (let index = 0; index < Math.min(total, 8); index += 1) {
      const tool = tools[index];
      const state = tool ? toolStatus(tool) : index < completed ? "passed" : index >= total - failed ? "failed" : "missing";
      sources.push({
        id: tool?.callId ?? `tool-${index}`,
        label: tool?.title ?? "tool",
        state,
        source: "tool",
      });
    }
  }
  if (hasPatch) {
    sources.push({ id: "patch", label: "patch", state: "passed", source: "patch" });
  }
  const missing = Math.max(0, total - completed - failed);
  const state: EvidenceState = failed > 0
    ? "failed"
    : total === 0
      ? hasPatch ? "incomplete" : "unknown"
      : missing > 0
        ? "incomplete"
        : "verified";
  return {
    state,
    verified: completed,
    failed,
    missing,
    stale: 0,
    total: total + (hasPatch ? 1 : 0),
    sources,
  };
}

export function missingEvidenceLabels(evidence: EvidenceSummary | undefined): string[] {
  if (!evidence) return [];
  return evidence.sources
    .filter((item) => item.state !== "passed")
    .map((item) => item.label);
}
