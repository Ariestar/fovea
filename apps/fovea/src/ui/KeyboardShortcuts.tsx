import { keymap, Text, View } from "nsh";
import { PageDialog } from "./PageDialog";
import { Glyph, Press } from "./atoms";
import { t } from "nsh/i18n";

/** Lists only shortcuts the app really binds; no prototype-only keys. */
export function KeyboardShortcuts(props: { onClose: () => void }) {
  const rows = [
    { id: "command-palette", keys: [keymap.label("mod+k")], label: "Open command palette" },
    { id: "park", keys: ["P"], label: "Park a thought" },
    { id: "contemplate", keys: ["T"], label: "Contemplate" },
    { id: "spotlight", keys: ["F"], label: "Toggle spotlight" },
    { id: "shortcuts", keys: ["?", keymap.label("ctrl+/")], label: "Keyboard shortcuts" },
    { id: "close", keys: ["Esc"], label: "Close dialog or overlay" },
  ];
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
      <View class="flex-col">
        <Each of={rows} key={(row) => row.id}>
          {(row, index) => (
            <View
              testID={`shortcut-${row().id}`}
              class={`flex-row items-center gap-[8px] min-h-[30px] ${
                index() < rows.length - 1 ? "border-b border-rule-soft" : ""
              }`}
            >
              <View class="w-[116px] shrink-0 flex-row items-center gap-[4px]">
                <Each of={row().keys} key="index">
                  {(key) => (
                    <View class="h-[20px] min-w-[20px] px-[5px] rounded-[5px] border border-rule-soft bg-surface items-center justify-center">
                      <Text class="text-(--size-caption) font-mono text-muted-foreground">
                        {key()}
                      </Text>
                    </View>
                  )}
                </Each>
              </View>
              <Text class="flex-1 text-(--size-caption) text-ink">{row().label}</Text>
            </View>
          )}
        </Each>
      </View>
    </PageDialog>
  );
}
