import type { AgentConfigOption } from "../store/types";

/** Agent `modes` and a `mode` config option are two representations of one choice. */
export function isModeConfigOption(option: Pick<AgentConfigOption, "id" | "name">): boolean {
  const id = option.id.trim().toLowerCase();
  const name = option.name.trim().toLowerCase();
  return ["mode", "modes", "mode_id"].includes(id) || name.includes("mode") || name.includes("模式");
}

/** Agent modes that grant broad execution access; used only for tone, never to hide a mode. */
export function isElevatedAgentMode(id: string, name: string): boolean {
  return /(bypass|accept.?edits|full.?access|danger|bypassPermissions|\bauto\b|dont.?ask|绕过|免审批|完全访问|接受编辑|自动)/i.test(`${id} ${name}`);
}

export function modeConfigOption(options: readonly AgentConfigOption[]): AgentConfigOption | null {
  return options.find(isModeConfigOption) ?? null;
}

export function visibleModelOptions(options: readonly AgentConfigOption[]): AgentConfigOption[] {
  return options.filter((option) => !isModeConfigOption(option));
}
