import { Image, Text, View } from "nsh";
import type { Bounds, ImageAsset, JSX, ViewStyle } from "nsh";
import { Button } from "nsh/base";
import { transitionStyle } from "./motion";
import arrowLeftIcon from "./icons/arrow-left.svg";
import arrowUpIcon from "./icons/arrow-up.svg";
import asteriskIcon from "./icons/asterisk.svg";
import branchIcon from "./icons/branch.svg";
import chevronIcon from "./icons/chevron.svg";
import checkIcon from "./icons/check.svg";
import circleFilledIcon from "./icons/circle-filled.svg";
import circleIcon from "./icons/circle.svg";
import clockIcon from "./icons/clock.svg";
import closeIcon from "./icons/close.svg";
import copyIcon from "./icons/copy.svg";
import diamondIcon from "./icons/diamond.svg";
import homeIcon from "./icons/home.svg";
import keyboardIcon from "./icons/keyboard.svg";
import menuIcon from "./icons/menu.svg";
import panelIcon from "./icons/panel.svg";
import panelLeftIcon from "./icons/panel-left.svg";
import plusIcon from "./icons/plus.svg";
import resetIcon from "./icons/reset.svg";
import searchIcon from "./icons/search.svg";
import settingsIcon from "./icons/settings.svg";
import sparkleIcon from "./icons/sparkle.svg";
import terminalIcon from "./icons/terminal.svg";
import worktreeIcon from "./icons/worktree.svg";

/** The prototype's marks, drawn as monochrome vector icons that follow the text color. */
const marks: Record<string, ImageAsset> = {
  "◇": diamondIcon,
  "▾": chevronIcon,
  "›": chevronIcon,
  "◫": panelIcon,
  "⑃": worktreeIcon,
  "×": closeIcon,
  "⑂": branchIcon,
  "◷": clockIcon,
  "⌂": homeIcon,
  "✳": asteriskIcon,
  "＋": plusIcon,
  "✧": sparkleIcon,
  "◧": panelLeftIcon,
  "☰": menuIcon,
  "⚙": settingsIcon,
  "⌕": searchIcon,
  "⌨": keyboardIcon,
  "↻": resetIcon,
  "⧉": copyIcon,
  ">_": terminalIcon,
  "✓": checkIcon,
  "○": circleIcon,
  "●": circleFilledIcon,
  "✕": closeIcon,
  "↑": arrowUpIcon,
  "←": arrowLeftIcon,
};

/** A pressable button with the app's hover, pressed, focus and disabled look. */
export function Press(props: {
  onPress?: () => void;
  onLayout?: (event: { bounds: Bounds }) => void;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  testID?: string;
  label?: string;
  class?: string;
  style?: ViewStyle;
  tooltip?: JSX.Element;
  children?: JSX.Element;
}) {
  // Variants win over plain classes, so a caller's own background (bg-ink,
  // bg-surface, ...) would be replaced by hover:bg-hover. Only add the
  // default state tint when the caller brings no background of its own.
  const ownBackground = (props.class ?? "").split(/\s+/).some((name) => name.startsWith("bg-"));
  const stateTint = ownBackground ? "hover:opacity-90 active:opacity-80" : "hover:bg-hover active:opacity-80";
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      expanded={props.expanded}
      selected={props.selected}
      tooltip={props.tooltip}
      onPress={props.onPress}
      onLayout={props.onLayout}
      style={{
        ...transitionStyle("background-color, border-color, color, opacity", "fast"),
        ...(props.style ?? {}),
      }}
      class={`flex-row items-center justify-center rounded-(--radius-control) focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 ${stateTint} ${props.class ?? ""}`}
    >
      {props.children}
    </Button>
  );
}

/** One of the prototype's restrained marks, as a monochrome SVG icon. */
export function Glyph(props: { mark: string; class?: string; style?: ViewStyle }) {
  const icon = marks[props.mark];
  if (!icon) {
    return <Text class={`text-(--size-caption) text-subtle ${props.class ?? ""}`}>{props.mark}</Text>;
  }
  const vertical = props.mark === "▾";
  return (
    <Image
      src={icon}
      accessible={false}
      accessibilityElementsHidden
      style={{
        ...(vertical ? { transform: "rotate(90deg)" } : {}),
        ...transitionStyle("transform", "fast"),
        ...(props.style ?? {}),
      }}
      class={`w-[14px] h-[14px] shrink-0 text-subtle tint-current ${props.class ?? ""}`}
    />
  );
}

export function Hairline(props: { class?: string }) {
  return (
    <View
      class={`h-px self-stretch bg-rule ${props.class ?? ""}`}
      style={transitionStyle("background-color", "normal")}
    />
  );
}

export function Dot(props: { tone?: "idle" | "run" | "error" | "ok"; class?: string }) {
  const tone = props.tone ?? "idle";
  const color =
    tone === "run"
      ? "bg-warn"
      : tone === "error"
        ? "bg-danger"
        : tone === "ok"
          ? "bg-verified"
          : "bg-subtle";
  return <View class={`w-[6px] h-[6px] rounded-full ${color} ${props.class ?? ""}`} />;
}

export function Meta(props: { children?: JSX.Element; class?: string }) {
  return (
    <Text class={`text-(--size-caption) text-subtle font-mono ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

export function Badge(props: { text: string; tone?: "plain" | "warn" | "danger" | "ok" }) {
  const tone = props.tone ?? "plain";
  const cls =
    tone === "warn"
      ? "bg-warn-bg text-warn"
      : tone === "danger"
        ? "bg-danger-bg text-danger"
        : tone === "ok"
          ? "bg-verified-bg text-verified"
          : "bg-surface text-muted-foreground";
  return (
    <View class={`px-[6px] py-[1px] rounded-full ${cls}`}>
      <Text class="text-(--size-caption) font-mono">{props.text}</Text>
    </View>
  );
}
