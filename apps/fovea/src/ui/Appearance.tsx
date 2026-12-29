import { Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button, Select } from "nsh/base";
import { Glyph } from "./atoms";
import type { FoveaStore } from "../store";
import { modes, stylesFor } from "../theme";
import { transitionStyle } from "./motion";

/** One native nsh/base Button trigger shared by every appearance Select. */
function SelectTrigger(props: {
  testID?: string;
  value: string;
  items: { value: string; title?: string }[];
}): JSX.Element {
  const title = () => props.items.find((item) => item.value === props.value)?.title ?? "";
  return (
    <Button
      testID={props.testID}
      class="w-full h-full flex-row items-center justify-between gap-2 px-2 rounded-(--radius-control) bg-surface border border-rule-soft hover:bg-hover active:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
      style={transitionStyle("background-color, border-color, color", "normal")}
    >
      <Text class="text-(--size-label) text-ink flex-1" style={{ numberOfLines: 1 }}>
        {title()}
      </Text>
      <Glyph mark="▾" class="text-subtle" />
    </Button>
  );
}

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
          trigger={<SelectTrigger testID="appearance-value" value={store.theme()} items={modes} />}
          class="min-w-[110px] h-[34px] rounded-(--radius-control) bg-surface"
          style={transitionStyle("background-color, border-color, color", "normal")}
        />
      </View>
      <Each of={stylesFor} key={(entry) => entry.scheme}>
        {(entry) => (
          <View class="flex-row items-center justify-between">
            <Text class="text-(--size-label) text-muted-foreground">{entry().scheme === "light" ? "浅色风格" : "深色风格"}</Text>
            <Select
              accessibilityLabel={entry().scheme === "light" ? "浅色风格" : "深色风格"}
              testID={`appearance-${entry().scheme}-style`}
              items={entry().items}
              value={store.styles()[entry().scheme]}
              onChange={({ value }) => {
                if (value) store.setStyle(entry().scheme, value);
              }}
              trigger={
                <SelectTrigger
                  value={store.styles()[entry().scheme]}
                  items={entry().items}
                />
              }
              class="min-w-[110px] h-[34px] rounded-(--radius-control) bg-surface"
              style={transitionStyle("background-color, border-color, color", "normal")}
            />
          </View>
        )}
      </Each>
    </View>
  );
}
