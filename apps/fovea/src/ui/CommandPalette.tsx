import { Text, View } from "nsh";
import { Command, Dialog } from "nsh/base";
import { Glyph } from "./atoms";
import { transitionStyle } from "./motion";

/** One action exposed by the native command palette. */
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

/**
 * Command palette built on nsh/base's Command: search filtering, keyboard
 * highlight, disabled skipping, Escape/back and the row list belong to the
 * component library. Only the action map comes from Shell.
 */
export function CommandPalette(props: {
  commands: () => PaletteCommand[];
  onClose: () => void;
}) {
  const byId = (id: string) => props.commands().find((command) => command.id === id);
  const items = () =>
    props.commands().map((command) => ({
      id: command.id,
      label: command.label,
      keywords: command.keywords ?? [],
      disabled: command.disabled === true,
    }));

  return (
    <Dialog
      animation="fade"
      testID="command-palette"
      style={transitionStyle("background-color, border-color", "normal")}
      open
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      accessibilityLabel="Command palette"
      accessibilityDescription="搜索并执行应用内命令。"
      class="w-[92%] max-w-[520px] m-auto shrink rounded-(--radius-panel) border border-rule bg-card overflow-hidden"
      backdropClass="bg-scrim/30"
    >
      <Command
        autoFocus
        items={items()}
        accessibilityLabel="Command palette"
        placeholder="Search…"
        searchPrefix={<Glyph mark="⌕" />}
        searchBarClass="h-[48px] px-[13px] gap-[8px] border-b border-rule-soft"
        searchClass="flex-1 min-w-0 bg-card text-(--size-label) text-ink placeholder:text-subtle caret-ink"
        listClass="max-h-[320px] p-[6px]"
        itemClass="min-h-[36px] px-[9px] py-[6px] rounded-(--radius-control) text-(--size-label) text-ink focus:bg-surface focus:text-ink disabled:opacity-40"
        separatorClass="h-px bg-rule-soft mx-[6px] my-[4px]"
        empty={
          <Text
            testID="command-empty"
            class="py-[18px] text-center text-(--size-label) text-muted-foreground"
          >
            No matches
          </Text>
        }
        renderItem={(entry) => {
          const command = byId(entry.id);
          return (
            <View testID={`command-${entry.id}`} class="flex-row items-center gap-[8px] flex-1 min-w-0">
              <Glyph mark={command?.icon ?? "◇"} />
              <Text
                class="flex-1 min-w-0 text-(--size-label) text-ink"
                style={{ numberOfLines: 1 }}
              >
                {entry.label}
              </Text>
              <If when={command?.hint}>
                <Text class="shrink text-(--size-caption) font-mono text-subtle">
                  {command?.hint ?? ""}
                </Text>
              </If>
            </View>
          );
        }}
        onSelect={({ id }) => {
          const command = byId(id);
          if (!command || command.disabled) return;
          props.onClose();
          command.run();
        }}
        onCancel={props.onClose}
      />
    </Dialog>
  );
}
