import { keymap, Text, View } from "nsh";
import { PageDialog } from "./PageDialog";
import { Glyph } from "./atoms";
import { t } from "nsh/i18n";

/** Lists only shortcuts the app really binds; no prototype-only keys. */
export function KeyboardShortcuts(props: { onClose: () => void }) {
  return (
    <PageDialog
      testID="shortcuts-overlay"
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      title={t("settings.nav.shortcuts")}
      leading={<Glyph mark="⌨" />}
      backTestID="shortcuts-close"
      class="max-w-[620px]"
    >
      <ShortcutList />
    </PageDialog>
  );
}

export function ShortcutList() {
  const rows = [
    { id: "command-palette", keys: [keymap.label("mod+k")], label: t("settings.shortcuts.palette") },
    { id: "park", keys: ["P"], label: t("settings.shortcuts.park") },
    { id: "contemplate", keys: ["T"], label: t("settings.shortcuts.contemplate") },
    { id: "spotlight", keys: ["F"], label: t("settings.shortcuts.spotlight") },
    { id: "shortcuts", keys: ["?", keymap.label("ctrl+/")], label: t("settings.shortcuts.shortcuts") },
    { id: "message-menu", keys: ["Shift+F10"], label: t("settings.shortcuts.messageMenu") },
    { id: "cycle-area", keys: ["F6", "Shift+F6"], label: t("focus.cycle") },
    { id: "quick-file", keys: [keymap.label("mod+p")], label: t("workspace.searchFiles") },
    { id: "workspace-terminal", keys: [keymap.label("ctrl+`")], label: t("workspace.tabTerminal") },
    { id: "workspace-find", keys: [keymap.label("mod+f")], label: t("settings.shortcuts.workspaceFind") },
    { id: "workspace-save", keys: [keymap.label("mod+s")], label: t("settings.shortcuts.workspaceSave") },
    { id: "agent-tui", keys: [keymap.label("mod+k")], label: t("settings.shortcuts.agentTui") },
    { id: "close", keys: ["Esc"], label: t("settings.shortcuts.close") },
  ];
  return (
    <View class="flex-col">
      <Each of={rows} key={(row) => row.id}>
        {(row) => (
          <View
            testID={`shortcut-${row().id}`}
            class="min-h-12 flex-row items-center gap-4 border-b border-rule-soft px-4 py-2.5 last:border-b-0"
          >
            <View class="w-32 shrink-0 flex-row items-center gap-1">
              <Each of={row().keys} key="index">
                {(key) => (
                  <View class="h-6 min-w-6 items-center justify-center rounded-(--radius-control) border border-rule bg-surface px-1.5">
                    <Text class="text-(--size-caption) font-mono text-muted-foreground">
                      {key()}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
            <Text class="flex-1 text-(--size-label) text-ink">{row().label}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
