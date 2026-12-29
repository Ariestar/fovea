/** One action in the native command palette. */
export interface PaletteCommand {
  id: string;
  label: string;
  /** Short mono hint shown at the end of the row (a shortcut or a category). */
  hint?: string;
  /** One of the app's restrained marks. */
  icon?: string;
  /** Extra search terms; labels always match too. */
  keywords?: string[];
  disabled?: boolean;
  run: () => void;
}

/** Case-insensitive label/keyword match, preserving command order. */
export function filterCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...commands];
  return commands.filter((command) => {
    const haystack = [command.label, ...(command.keywords ?? [])].join("\n").toLowerCase();
    return haystack.includes(needle);
  });
}

/** First command that can actually run; -1 when every match is disabled. */
export function firstEnabledIndex(commands: readonly PaletteCommand[]): number {
  return commands.findIndex((command) => !command.disabled);
}
