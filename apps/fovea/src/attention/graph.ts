import type { InstructionView } from "../model";

const ACTIVE_STATUSES = new Set(["waitingMachine", "needsHuman", "ready", "running"]);

export interface DependencyEffects {
  directlyUnblocks: string[];
  downstreamAffected: string[];
  blockedWaiters: number;
}

export interface InstructionGraph {
  direct(id: string): string[];
  downstream(id: string): string[];
  effects(id: string): DependencyEffects;
  decisionKeyFor(item: InstructionView): string;
  capabilityFor(item: InstructionView): string;
}

function isActive(item: InstructionView): boolean {
  return ACTIVE_STATUSES.has(item.status);
}

/** Builds a directed upstream→downstream graph from instruction dependencies. */
export function buildInstructionGraph(instructions: InstructionView[]): InstructionGraph {
  const byId = new Map(instructions.map((item) => [item.id, item]));
  const dependents = new Map<string, Set<string>>();
  for (const item of instructions) {
    for (const dependency of item.dependencies) {
      if (dependency.kind !== "instruction" || !dependency.instructionId) continue;
      const upstream = dependency.instructionId;
      const targets = dependents.get(upstream) ?? new Set<string>();
      targets.add(item.id);
      dependents.set(upstream, targets);
    }
  }
  const direct = (id: string): string[] => {
    const result: string[] = [];
    for (const target of dependents.get(id) ?? []) {
      const instruction = byId.get(target);
      if (instruction && isActive(instruction)) result.push(target);
    }
    return result.sort();
  };
  const downstream = (id: string): string[] => {
    const directIds = new Set(direct(id));
    const seen = new Set<string>([id]);
    const queue = [...directIds];
    const result = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (!seen.add(current)) continue;
      for (const target of dependents.get(current) ?? []) {
        const instruction = byId.get(target);
        if (!instruction || !isActive(instruction)) continue;
        if (!directIds.has(target)) result.add(target);
        queue.push(target);
      }
    }
    return [...result].sort();
  };
  return {
    direct,
    downstream,
    effects(id) {
      const directlyUnblocks = direct(id);
      const downstreamAffected = downstream(id);
      return {
        directlyUnblocks,
        downstreamAffected,
        blockedWaiters: directlyUnblocks.length + downstreamAffected.length,
      };
    },
    decisionKeyFor(item) {
      if (item.reason === "dependencyFailed") {
        const failed = item.dependencyStates
          .filter((dependency) => dependency.status === "failed")
          .map((dependency) =>
            dependency.kind === "instruction"
              ? `instruction:${dependency.instructionId ?? "unknown"}`
              : `condition:${dependency.key ?? "unknown"}`,
          )
          .sort();
        return `dependency-failed:${failed.join(",") || item.id}`;
      }
      if (item.reason === "permissionRequired") {
        return `capability:${item.neededCapability ?? item.requiredCapability ?? "unknown"}`;
      }
      return `instruction:${item.id}`;
    },
    capabilityFor(item) {
      return item.neededCapability ?? item.requiredCapability ?? "";
    },
  };
}

export function mergeDependencyEffects(entries: { effects?: DependencyEffects }[]): DependencyEffects {
  const direct = new Set<string>();
  const downstream = new Set<string>();
  for (const entry of entries) {
    for (const id of entry.effects?.directlyUnblocks ?? []) direct.add(id);
    for (const id of entry.effects?.downstreamAffected ?? []) downstream.add(id);
  }
  for (const id of direct) downstream.delete(id);
  return {
    directlyUnblocks: [...direct].sort(),
    downstreamAffected: [...downstream].sort(),
    blockedWaiters: direct.size + downstream.size,
  };
}
