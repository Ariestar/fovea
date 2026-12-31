import { Image, Text, View } from "nsh";
import type { Bounds, ImageAsset, JSX, ViewStyle } from "nsh";
import { Button, Tooltip } from "nsh-ui";
import { transitionStyle } from "./motion";
import browserIcon from "./icons/browser.svg";
import splitIcon from "./icons/split.svg";
import expandIcon from "./icons/expand.svg";
import shrinkIcon from "./icons/shrink.svg";
import diagnosticsIcon from "./icons/diagnostics.svg";
import pullIcon from "./icons/pull.svg";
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
import fileIcon from "./icons/file.svg";
import folderIcon from "./icons/folder.svg";
import bookmarkIcon from "./icons/bookmark.svg";
import agentIcon from "./icons/agent.svg";
import trashIcon from "./icons/trash.svg";
import pencilIcon from "./icons/pencil.svg";
import shieldIcon from "./icons/shield.svg";
import messageIcon from "./icons/message.svg";
import bellIcon from "./icons/bell.svg";
import focusIcon from "./icons/focus.svg";
import refreshIcon from "./icons/refresh.svg";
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
  "▣": browserIcon,
  split: splitIcon,
  expand: expandIcon,
  shrink: shrinkIcon,
  diagnostics: diagnosticsIcon,
  pull: pullIcon,
  file: fileIcon,
  folder: folderIcon,
  bookmark: bookmarkIcon,
  agent: agentIcon,
  trash: trashIcon,
  pencil: pencilIcon,
  shield: shieldIcon,
  message: messageIcon,
  bell: bellIcon,
  focus: focusIcon,
  refresh: refreshIcon,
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
  forward: arrowLeftIcon,
};

/** A pressable button with the app's hover, pressed, focus and disabled look. */
export function Press(props: {
  onPress?: (event?: { clickCount?: number }) => void;
  onLayout?: (event: { bounds: Bounds }) => void;
  disabled?: boolean;
  expanded?: boolean;
  disclosure?: boolean;
  selected?: boolean;
  testID?: string;
  label?: string;
  class?: string;
  style?: ViewStyle;
  tooltip?: JSX.Element;
  row?: boolean;
  primary?: boolean;
  children?: JSX.Element;
}) {
  const gap = /(?:^|\s)(gap-\[[^\]]+\])/.exec(props.class ?? "")?.[1] ?? "gap-[4px]";
  const contentClass = () => [
    "min-w-0",
    props.row ? "w-full justify-start" : "justify-center",
    props.class?.includes("flex-col") ? "flex-col" : "flex-row",
    props.class?.includes("items-start") ? "items-start" : "items-center",
    gap,
  ].join(" ");
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      expanded={props.expanded}
      expandable={props.disclosure === true}
      hasPopup={props.expanded !== undefined && props.disclosure !== true}
      selected={props.selected}
      tooltip={props.tooltip}
      variant={props.primary ? "default" : "ghost"}
      size="sm"
      onPress={props.onPress}
      onLayout={props.onLayout}
      style={props.style}
      class={`flex-row items-center justify-center ${props.row ? "h-auto" : ""} ${props.class ?? ""}`}
    >
      <View class={contentClass()}>
        {props.children}
      </View>
    </Button>
  );
}

export function hint(text: string) {
  return (
    <Tooltip delay={500} class="px-[8px] py-[4px] rounded-(--radius-control) border border-rule bg-popover">
      <Text class="text-(--size-caption) text-ink">{text}</Text>
    </Tooltip>
  );
}

/** Compact toolbar action using the shared library Button in icon-only form. */
export function IconButton(props: {
  mark: string;
  label: string;
  testID?: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  small?: boolean;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={hint(props.label)}
      variant="ghost"
      size={props.small ? "xs" : "sm"}
      iconOnly
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
      class="shrink-0"
    >
      <Glyph mark={props.mark} class={props.selected ? "text-ink" : "text-muted-foreground"} />
    </Button>
  );
}

/** One of the prototype's restrained marks, as a monochrome SVG icon. */
export function Glyph(props: { mark: string; class?: string; style?: ViewStyle }) {
  if (!marks[props.mark]) {
    return <Text class={`text-(--size-caption) text-subtle ${props.class ?? ""}`}>{props.mark}</Text>;
  }
  return (
    <Image
      src={marks[props.mark]}
      accessible={false}
      accessibilityElementsHidden
      style={{
        ...(props.mark === "forward" ? { transform: "rotate(180deg)" } : {}),
          ...(props.mark === "▾" ? { transform: "rotate(90deg)" } : {}),
        ...transitionStyle("transform", "fast"),
        ...(props.style ?? {}),
      }}
      class={`w-[16px] h-[16px] shrink-0 text-subtle tint-current ${props.class ?? ""}`}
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
