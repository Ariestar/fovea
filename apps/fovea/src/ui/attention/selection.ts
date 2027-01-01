import { windowSize } from "nsh";
import type { InstructionView } from "../../model";
import type { FoveaStore } from "../../store";

/** The current attention item, ordered by nearest real deadline. */
export function primaryDecisionFor(store: FoveaStore): InstructionView | null {
  const needs = store.attention()?.needsHuman ?? [];
  if (needs.length === 0) return null;
  const deadlines = store.attentionDeadlines();
  return [...needs].sort(
    (left, right) =>
      (deadlines[left.id] ?? Number.POSITIVE_INFINITY) -
      (deadlines[right.id] ?? Number.POSITIVE_INFINITY),
  )[0] ?? null;
}

export const attentionGateMinHeight = 420;

export function attentionGateAvailable(): boolean {
  return windowSize().height >= attentionGateMinHeight;
}
