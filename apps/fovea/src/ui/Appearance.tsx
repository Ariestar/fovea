import { Text, View } from "nsh";
import { Select } from "nsh/base";
import type { FoveaStore } from "../store";
import { modes, stylesFor } from "../theme";

export function Appearance(props: { store: FoveaStore }) {
  const store = props.store;
  return (
    <View class="gap-(--space-row) px-2">
      <View class="flex-row items-center justify-between">
        <Text class="text-(--size-label) text-muted-foreground">外观</Text>
        <Select
          accessibilityLabel="外观"
          testID="appearance-mode"
          items={modes}
          value={store.theme()}
          onChange={({ value }) => {
            if (value === "system" || value === "light" || value === "dark") store.setTheme(value);
          }}
          class="min-w-[110px] h-[34px] rounded-(--radius-control) bg-surface px-2"
          trigger={
            <View class="flex-row items-center gap-2">
              <Text testID="appearance-value" class="text-(--size-label) text-ink flex-1">
                {modes.find(item => item.value === store.theme())?.title}
              </Text>
              <Text class="text-subtle">▾</Text>
            </View>
          }
        />
      </View>
      <Each of={stylesFor} key={(entry) => entry.scheme}>
        {(entry) => (
          <View class="flex-row items-center justify-between">
            <Text class="text-(--size-label) text-muted-foreground">{entry().scheme === "light" ? "浅色风格" : "深色风格"}</Text>
            <Select items={entry().items} value={store.styles()[entry().scheme]}
              onChange={({value}) => { if (value) store.setStyle(entry().scheme, value); }} />
          </View>
        )}
      </Each>
    </View>
  );
}
