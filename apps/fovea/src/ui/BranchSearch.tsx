import { View } from "nsh";

import { Glyph, Press } from "./atoms";
import { createPresence, transitionStyle } from "./motion";
import { t } from "nsh/i18n";
import { Input } from "nsh-ui";

/** The branch search field: a native input with a clear button while it holds text. */
export function BranchSearch(props: {
  query: () => string;
  onChange: (value: string) => void;
  /** Reports IME composition so the list can wait for committed search text. */
  onCompositionChange?: (composing: boolean) => void;
  /** Sits inside a shared search surface without drawing a second border. */
  embedded?: boolean;
  placeholder?: string;
}) {
  const clear = createPresence(() => props.query().length > 0, {
    enter: "pop",
    exit: "fade",
    enterSpeed: "instant",
    exitSpeed: "instant",
  });
  return (
    <View
      class={`flex-row items-center gap-2 rounded-(--radius-control) focus-within:border-ring ${
        props.embedded
          ? "h-[30px] px-1"
          : "h-[32px] px-2 border border-rule-soft bg-card"
      }`}
      style={transitionStyle("background-color", "fast")}
    >
      <Glyph mark="⌕" />
      <Input
        testID="branch-search"
        variant="unstyled"
        accessibilityLabel={t("a11y.searchBranches")}
        value={props.query()}
        onChange={(event) => props.onChange(event.value)}
        onCompositionChange={(event) => props.onCompositionChange?.(event.composing)}
        placeholder={props.placeholder ?? t("branch.searchPlaceholder")}
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
        class="flex-1 min-w-0 self-stretch bg-transparent text-(--size-label) text-ink placeholder:text-subtle caret-ink"
      />
      <If when={clear.mounted()}>
        <Press
          testID="branch-search-clear"
          label={t("a11y.clearSearch")}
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
