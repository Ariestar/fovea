import { keymap, signal, Text, View } from "nsh";
import { Command } from "nsh/base";
import { Glyph } from "./atoms";
import { PageDialog } from "./PageDialog";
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
  keymap.bind("escape", props.onClose, { when: "notEditing" });
  const byId = (id: string) => props.commands().find((command) => command.id === id);
  const items = () =>
    props.commands().map((command) => ({
      id: command.id,
      label: command.label,
      keywords: command.keywords ?? [],
      disabled: command.disabled === true,
    }));
  return (
    <PageDialog
      testID="command-overlay"
      title={t("common.commands")}
      accessibilityLabel="Command palette"
      backTestID="command-close"
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      escape={false}
      class="max-w-[720px]"
    >
      <View testID="command-palette" class="flex-col">
        <View class="overflow-hidden rounded-(--radius-panel) border border-rule-soft bg-card">
          <Command
            autoFocus
            query={query()}
            onQueryChange={(event) => query.set(event.query)}
            items={items()}
            accessibilityLabel="Command palette"
            placeholder="Search commands…"
            searchPrefix={<Glyph mark="⌕" />}
            searchBarClass="h-[50px] px-[15px] gap-[9px] flex-row items-center border-b border-rule-soft"
            searchClass="flex-1 min-w-0 bg-card text-(--size-body) text-ink placeholder:text-subtle caret-ink"
            listClass="p-[6px]"
            itemClass="min-h-[40px] px-[10px] py-[8px] rounded-(--radius-control) text-(--size-label) text-ink focus:bg-surface focus:text-ink disabled:opacity-40"
            separatorClass="h-px bg-rule-soft mx-[8px] my-[5px]"
            empty={
              <Text
                testID="command-empty"
                class="py-[22px] text-center text-(--size-label) text-muted-foreground"
              >
                No matches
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
        </View>
      </View>
    </PageDialog>
  );
}
