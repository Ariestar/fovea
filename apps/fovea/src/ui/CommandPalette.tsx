import { computed, signal, Text, View } from "nsh";
import { Command, CommandDialog } from "nsh-ui";
import { Glyph, Press } from "./atoms";
import type { IconName } from "./atoms";
import { t } from "nsh/i18n";

/** One action exposed by the native command palette. */
export interface PaletteCommand {
  id: string;
  label: string;
  /** Short mono hint shown at the end of the row (a shortcut or a category). */
  hint?: string;
  /** One of the app's restrained marks. */
  icon?: IconName;
  /** Extra search terms; labels always match too. */
  keywords?: string[];
  disabled?: boolean;
  run: () => void;
}

/** Keyboard navigation shared by commands and file search. */
export function CommandPalette(props: {
  commands: () => PaletteCommand[];
  filesOnly: boolean;
  fileIndex: { nextOffset: number | null } | null;
  error: string | null;
  onSearch: (query: string) => void;
  onMore: () => void;
  onClose: () => void;
}) {
  const query = signal("");
  const title = () => props.filesOnly ? t("workspace.searchFiles") : t("command.palette");
  const byId = computed(() => new Map(props.commands().map((command) => [command.id, command])));
  const items = () =>
    Array.from(byId().values(), (command) => ({
      id: command.id,
      label: command.label,
      keywords: command.keywords ?? [],
      disabled: command.disabled === true,
    }));
  return (
    <CommandDialog
      open
      accessibilityLabel={title()}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      class="max-w-[720px]"
    >
      <Command
        testID="command-palette"
        autoFocus
        query={query()}
        onQueryChange={(event) => { query.set(event.query); props.onSearch(event.query); }}
        items={items()}
        accessibilityLabel={title()}
        searchAccessibilityLabel={title()}
        placeholder={props.filesOnly ? title() : t("sidebar.commands")}
        listClass="p-1.5"
        itemClass="min-h-[40px] px-2.5 py-2 rounded-(--radius-control) text-(--size-label) text-ink focus:bg-sidebar-accent focus:text-ink disabled:opacity-40"
        separatorClass="h-px bg-rule-soft mx-2 my-1"
        empty={
          <Text
            testID="command-empty"
            class="py-5.5 text-center text-(--size-label) text-muted-foreground"
          >
            {props.filesOnly ? (!props.fileIndex ? props.error ?? "" : t("workspace.noFileMatches")) : t("command.empty")}
          </Text>
        }
        renderItem={(entry) => {
          const command = byId().get(entry.id);
          return (
            <View
              testID={`command-${entry.id}`}
              class="flex-row items-center gap-2.5 flex-1 min-w-0"
            >
              <If when={command?.icon}>
                <Glyph mark={command!.icon!} />
              </If>
              <Text
                class="flex-1 min-w-0 text-(--size-label) text-ink"
                style={{ numberOfLines: 1 }}
              >
                {entry.label}
              </Text>
              <If when={command?.hint}>
                <Text class="shrink max-w-[45%] text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                  {command?.hint ?? ""}
                </Text>
              </If>
            </View>
          );
        }}
        onSelect={({ id }) => {
          const command = byId().get(id);
          if (!command || command.disabled) return;
          props.onClose();
          command.run();
        }}
        onCancel={props.onClose}
      />
      <If when={props.filesOnly && props.fileIndex?.nextOffset != null}>
        <Press row testID="command-more-files" label={t("workspace.moreFiles")} onPress={props.onMore} class="h-9 px-3">
          <Text class="text-(--size-label) text-muted-foreground">{t("workspace.moreFiles")}</Text>
        </Press>
      </If>
    </CommandDialog>
  );
}
