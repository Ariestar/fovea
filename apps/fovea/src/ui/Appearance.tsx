import { Text, View } from "nsh";
import { MenuButton } from "nsh/base";
import { Glyph, Press } from "./atoms";
import type { FoveaStore } from "../store";
import { modes, stylesFor } from "../theme";
import { transitionStyle } from "./motion";

interface Choice {
  value: string;
  title: string;
}

/**
 * One appearance choice backed by the operating system's own menu. The trigger
 * is ordinary app chrome; the list, keyboard handling, check marks and placement
 * belong to the platform.
 */
function SettingChoice(props: {
  testID?: string;
  label: string;
  value: string;
  items: Choice[];
  onChange: (value: string) => void;
}) {
  const current = () =>
    props.items.find((item) => item.value === props.value)?.title ?? props.value;
  return (
    <View class="flex-row items-center justify-between gap-3">
      <Text class="text-(--size-label) text-muted-foreground">{props.label}</Text>
      <MenuButton
        testID={props.testID}
        accessibilityLabel={props.label}
        items={props.items.map((item) => ({
          id: item.value,
          label: item.title,
          checked: item.value === props.value,
        }))}
        onSelect={({ id }) => {
          if (props.items.some((item) => item.value === id)) props.onChange(id);
        }}
        class="w-[160px] h-[36px] flex-row items-center justify-between gap-2 rounded-(--radius-control) border border-rule-soft bg-surface px-3 hover:bg-hover active:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
        style={transitionStyle("background-color, border-color, color", "fast")}
      >
        <Text
          class="flex-1 min-w-0 text-(--size-label) text-ink"
          style={{ numberOfLines: 1 }}
        >
          {current()}
        </Text>
        <Glyph mark="▾" />
      </MenuButton>
    </View>
  );
}

/** The Settings panel's appearance section. Rendered inside the anchored popover. */
export function Appearance(props: { store: FoveaStore; onClose?: () => void }) {
  const store = props.store;
  return (
    <View testID="settings-panel" class="flex-col gap-[14px]">
      <View class="flex-row items-center gap-[8px]">
        <Glyph mark="⚙" />
        <Text class="flex-1 text-(--size-title) font-semibold text-ink">设置</Text>
        <Press
          testID="settings-close"
          onPress={props.onClose}
          label="关闭设置"
          class="w-[28px] h-[28px]"
        >
          <Glyph mark="×" />
        </Press>
      </View>

      <View class="flex-col gap-[10px]">
        <SettingChoice
          testID="appearance-mode"
          label="外观"
          value={store.theme()}
          items={modes}
          onChange={(value) => {
            if (value === "system" || value === "light" || value === "dark") {
              store.setTheme(value);
            }
          }}
        />
        <Each of={stylesFor} key={(entry) => entry.scheme}>
          {(entry) => (
            <SettingChoice
              testID={`appearance-${entry().scheme}-style`}
              label={entry().scheme === "light" ? "浅色风格" : "深色风格"}
              value={store.styles()[entry().scheme]}
              items={entry().items}
              onChange={(value) => store.setStyle(entry().scheme, value)}
            />
          )}
        </Each>
      </View>
    </View>
  );
}
