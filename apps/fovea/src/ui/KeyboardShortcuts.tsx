import { keymap, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { dialogClass } from "./dialogParts";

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
    <Dialog
      animation="fade"
      testID="shortcuts-overlay"
      style={transitionStyle("background-color, border-color", "normal")}
      open
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      accessibilityLabel="Keyboard shortcuts"
      accessibilityDescription="所有真实可用的键盘快捷键。"
      class={`${dialogClass} max-w-[430px]`}
      backdropClass="bg-scrim/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="⌨" />
        <Text class="flex-1 text-(--size-title) font-semibold text-ink">Keyboard shortcuts</Text>
        <Press
          onPress={props.onClose}
          testID="shortcuts-close"
          label="关闭快捷键"
          class="w-[24px] h-[24px]"
        >
          <Glyph mark="×" />
        </Press>
      </View>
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
      <Text class="text-(--size-caption) text-subtle">P、T、F 不会在输入框里触发；Mod+K 在编辑时仍可打开命令面板。</Text>
    </Dialog>
  );
}
