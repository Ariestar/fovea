import { View } from "nsh";
import { Input } from "nsh/base";
import { Glyph, Press } from "./atoms";
import { createPresence, transitionStyle } from "./motion";

/** The branch search field: a native input with a clear button while it holds text. */
export function BranchSearch(props: { query: () => string; onChange: (value: string) => void }) {
  const clear = createPresence(() => props.query().length > 0, {
    enter: "pop",
    exit: "fade",
    enterSpeed: "instant",
    exitSpeed: "instant",
  });
  return (
    <View
      class="flex-row items-center gap-[4px] h-[32px] px-[8px] rounded-(--radius-control) border border-rule-soft bg-card focus-within:border-ring"
      style={transitionStyle("border-color, background-color", "fast")}
    >
      <Input
        testID="branch-search"
        accessibilityLabel="搜索分支"
        value={props.query()}
        onChange={(event) => props.onChange(event.value)}
        placeholder="搜索分支"
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
        class="flex-1 min-w-0 self-stretch bg-card text-(--size-label) text-ink placeholder:text-subtle caret-ink"
      />
      <If when={clear.mounted()}>
        <Press
          testID="branch-search-clear"
          label="清除搜索"
          onPress={() => props.onChange("")}
          style={clear.motion.style}
          class="w-[22px] h-[22px] shrink-0"
        >
          <Glyph mark="×" />
        </Press>
      </If>
    </View>
  );
}
