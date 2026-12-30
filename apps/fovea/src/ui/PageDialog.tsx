import { keymap, Scroll, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { t } from "nsh/i18n";
import type { JSX } from "nsh";
import { Glyph, Press } from "./atoms";
import { createPresence, transitionStyle } from "./motion";

interface PageDialogProps {
  /** Defaults to open; closing animates the page out while keeping its content. */
  open?: boolean;
  onOpenChange?: (event: { open: boolean }) => void;
  title: string;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  backTestID?: string;
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
  escape?: boolean;
  children?: JSX.Element;
}

function PageSurface(props: PageDialogProps) {
  if (props.escape !== false) {
    keymap.bind("escape", () => props.onOpenChange?.({ open: false }), { when: "always" });
  }
  return (
    <View class="flex-1 min-h-0 flex-col">
      <TitleBar class="shrink-0 bg-background border-b border-rule-soft">
        <View class="w-full h-[48px] flex-row items-center gap-[10px] px-[14px]">
          <Press
            testID={props.backTestID}
            onPress={() => props.onOpenChange?.({ open: false })}
            label={t("common.back")}
            class="w-[32px] h-[32px] shrink-0 rounded-full border border-rule-soft bg-surface"
          >
            <Glyph mark="←" class="text-ink" />
          </Press>
          {props.leading}
          <Text
            role="header"
            accessibilityLevel={1}
            class="flex-1 min-w-0 text-(--size-subtitle) font-semibold tracking-[-0.01em] text-ink"
            style={{ numberOfLines: 1 }}
          >
            {props.title}
          </Text>
          {props.trailing}
        </View>
      </TitleBar>
      <Scroll class="flex-1 min-h-0" contentClass="items-center">
        <View
          class={`w-full self-center flex-col gap-[18px] px-[24px] pt-[28px] pb-[56px] ${props.class ?? ""}`}
        >
          {props.children}
        </View>
      </Scroll>
    </View>
  );
}

/**
 * A full-window page with its own native title bar. It is the only active
 * screen while open; the shell beneath is hidden from assistive tech and pointers.
 */
export function PageDialog(props: PageDialogProps) {
  const presence = createPresence(() => props.open !== false, {
    enter: "rise",
    exit: "rise",
    enterSpeed: "fast",
    exitSpeed: "fast",
  });
  return (
    <If when={presence.mounted()}>
      <View
        testID={props.testID}
        role="region"
        accessibilityLabel={props.accessibilityLabel ?? props.title}
        class="flex-col bg-canvas"
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          zIndex: 100,
          ...presence.motion.style,
          ...transitionStyle("background-color", "normal"),
        }}
      >
        <PageSurface {...props} />
      </View>
    </If>
  );
}
