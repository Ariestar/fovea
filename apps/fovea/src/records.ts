import type { ModelChoice, PermissionOption, PlanEntry } from "./protocol";
import { isRecord } from "./validation";

export type ParsedRecord<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function parseModelChoices(
  value: unknown,
  label = "config.models",
): ParsedRecord<ModelChoice[]> {
  if (!Array.isArray(value)) return { ok: false, error: `${label} must be an array` };
  const choices: ModelChoice[] = [];
  for (const item of value) {
    if (!isRecord(item)) return { ok: false, error: `${label} entries must be objects` };
    if (typeof item.value !== "string" || item.value.length === 0) {
      return { ok: false, error: `${label}[].value must be a non-empty string` };
    }
    if (typeof item.name !== "string") {
      return { ok: false, error: `${label}[].name must be a string` };
    }
    choices.push({
      value: item.value,
      name: item.name.length > 0 ? item.name : item.value,
    });
  }
  return { ok: true, value: choices };
}

export function parsePlanEntries(value: unknown): ParsedRecord<PlanEntry[]> {
  if (!Array.isArray(value)) return { ok: false, error: "plan.entries must be an array" };
  const entries: PlanEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) return { ok: false, error: "plan.entries must contain objects" };
    const content = item.content;
    if (typeof content !== "string") {
      return { ok: false, error: "plan entry content must be a string" };
    }
    const priority = item.priority ?? undefined;
    if (priority !== undefined && typeof priority !== "string") {
      return { ok: false, error: "plan entry priority must be a string when present" };
    }
    const status = item.status ?? undefined;
    if (status !== undefined && typeof status !== "string") {
      return { ok: false, error: "plan entry status must be a string when present" };
    }
    entries.push({
      content,
      ...(priority !== undefined ? { priority } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  }
  return { ok: true, value: entries };
}

export function parsePermissionOptions(value: unknown): ParsedRecord<PermissionOption[]> {
  if (!Array.isArray(value)) return { ok: false, error: "permission.options must be an array" };
  const options: PermissionOption[] = [];
  for (const item of value) {
    if (!isRecord(item)) return { ok: false, error: "permission.options must contain objects" };
    const optionId = item.optionId;
    if (typeof optionId !== "string" || optionId.length === 0) {
      return { ok: false, error: "permission option optionId must be a non-empty string" };
    }
    const name = item.name;
    if (typeof name !== "string") {
      return { ok: false, error: "permission option name must be a string" };
    }
    const kind = item.kind;
    if (typeof kind !== "string") {
      return { ok: false, error: "permission option kind must be a string" };
    }
    options.push({ optionId, name, kind });
  }
  return { ok: true, value: options };
}
