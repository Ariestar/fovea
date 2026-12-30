import { signal, Text, View } from "nsh";
import { Command, CommandDialog } from "nsh-ui";
import { Glyph } from "./atoms";
import { t } from "nsh/i18n";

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

/** Full-page command palette. */
export function CommandPalette(props: {
  commands: () => PaletteCommand[];
  onClose: () => void;
}) {
  const query = signal("");
  const byId = (id: string) => props.commands().find((command) => command.id === id);
  const items = () =>
    props.commands().map((command) => ({
      id: command.id,
      label: command.label,
      keywords: command.keywords ?? [],
      disabled: command.disabled === true,
    }));
  return (
    <CommandDialog
      open
      accessibilityLabel={t("command.palette")}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      class="max-w-[720px]"
    >
      <Command
        testID="command-palette"
        autoFocus
        query={query()}
        onQueryChange={(event) => query.set(event.query)}
        items={items()}
        accessibilityLabel={t("command.palette")}
        searchAccessibilityLabel={t("command.palette")}
        placeholder={t("sidebar.commands")}
        listClass="p-[6px]"
        itemClass="min-h-[40px] px-[10px] py-[8px] rounded-(--radius-control) text-(--size-label) text-ink focus:bg-sidebar-accent focus:text-ink disabled:opacity-40"
        separatorClass="h-px bg-rule-soft mx-[8px] my-[5px]"
        empty={
          <Text
            testID="command-empty"
            class="py-[22px] text-center text-(--size-label) text-muted-foreground"
          >
            {t("command.empty")}
          </Text>
        }
        renderItem={(entry) => {
          const command = byId(entry.id);
          return (
            <View
              testID={`command-${entry.id}`}
              class="flex-row items-center gap-[10px] flex-1 min-w-0"
            >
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
    </CommandDialog>
  );
}
