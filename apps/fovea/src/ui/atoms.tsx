import { Image, Text, token, View } from "nsh";
import type { Bounds, JSX, ViewStyle } from "nsh";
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
import arrowDownIcon from "./icons/arrow-down.svg";
import asteriskIcon from "./icons/asterisk.svg";
import branchIcon from "./icons/branch.svg";
import chevronIcon from "./icons/chevron.svg";
import starIcon from "./icons/star.svg";
import starredIcon from "./icons/starred.svg";
import checkIcon from "./icons/check.svg";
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
const marks = {
  star: starIcon,
  starred: starredIcon,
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
  "✕": closeIcon,
  "↑": arrowUpIcon,
  "↓": arrowDownIcon,
  "←": arrowLeftIcon,
  forward: arrowLeftIcon,
  check: checkIcon,
  reset: resetIcon,
} as const;

export type IconName = keyof typeof marks;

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
  variant?: "primary" | "secondary" | "outline" | "ghost" | "danger";
  size?: "xs" | "sm" | "md";
  children?: JSX.Element;
}) {
  const gap = /(?:^|\s)(gap-[^\s]+)/.exec(props.class ?? "")?.[1] ?? "gap-1";
  const align = /(?:^|\s)(items-[^\s]+)/.exec(props.class ?? "")?.[1] ?? "items-center";
  const contentClass = () => [
    "min-w-0",
    props.row ? "w-full justify-start" : "justify-center",
    props.class?.includes("flex-col") ? "flex-col" : "flex-row",
    align,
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
      variant={
        props.variant === "primary"
          ? "default"
          : props.variant === "danger"
            ? "destructive"
            : props.variant ?? "ghost"
      }
      size={props.size ?? "sm"}
      onPress={props.onPress}
      onLayout={props.onLayout}
      style={props.style}
      class={`flex-row ${align} justify-center ${props.row ? "h-auto" : ""} ${props.class ?? ""}`}
    >
      <View class={contentClass()}>
        {props.children}
      </View>
    </Button>
  );
}

export function hint(text: string) {
  return (
    <Tooltip delay={500} class="px-2 py-1 rounded-(--radius-control) border border-rule bg-popover">
      <Text class="text-(--size-caption) text-ink">{text}</Text>
    </Tooltip>
  );
}

/** Compact toolbar action using the shared library Button in icon-only form. */
export function IconButton(props: {
  mark: IconName;
  label: string;
  testID?: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
  disclosure?: boolean;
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
      expanded={props.expanded}
      expandable={props.disclosure === true}
      hasPopup={props.expanded !== undefined && props.disclosure !== true}
      onPress={props.onPress}
      class="shrink-0"
    >
      <Glyph mark={props.mark} class={props.selected ? "text-ink" : "text-muted-foreground"} />
    </Button>
  );
}

/** Compact toolbar trigger with the shared chip geometry, used by composer and filters. */
export function Chip(props: {
  label: string;
  testID?: string;
  tone?: "quiet" | "surface" | "danger" | "warn";
  expanded?: boolean;
  selected?: boolean;
  disabled?: boolean;
  onPress?: (event?: { clickCount?: number }) => void;
  class?: string;
  children?: JSX.Element;
}) {
  const shell = () =>
    props.tone === "surface"
      ? { backgroundColor: token("surface") }
      : props.tone === "danger"
        ? { backgroundColor: token("danger-bg"), borderColor: token("danger"), borderWidth: 1 }
        : props.tone === "warn"
          ? { backgroundColor: token("warn-bg"), borderColor: token("rule-soft"), borderWidth: 1 }
          : {};
  const text = () =>
    props.tone === "danger" ? "text-danger" : props.tone === "warn" ? "text-warn" : props.tone === "surface" ? "text-ink" : "text-muted-foreground";
  return (
    <View
      class={`h-7 max-w-full shrink-0 flex-row items-center rounded-(--radius-control) ${props.class ?? ""}`}
      style={{ ...shell(), ...transitionStyle() }}
    >
      <Press
        testID={props.testID}
        label={props.label}
        variant="ghost"
        size="sm"
        expanded={props.expanded}
        selected={props.selected}
        disabled={props.disabled}
        onPress={props.onPress}
        class={`h-7 max-w-full gap-1.5 rounded-(--radius-control) px-2 ${text()}`}
      >
        {props.children}
      </Press>
    </View>
  );
}

/** One of the prototype's restrained marks, as a monochrome SVG icon. */
export function Glyph(props: { mark: IconName; class?: string; style?: ViewStyle; testID?: string }) {
  return (
    <Image
      testID={props.testID}
      src={marks[props.mark]}
      accessible={false}
      accessibilityElementsHidden
      style={{
        ...(props.mark === "forward" ? { transform: "rotate(180deg)" } : {}),
          ...(props.mark === "▾" ? { transform: "rotate(90deg)" } : {}),
        ...transitionStyle("transform", "fast"),
        ...(props.style ?? {}),
      }}
      class={`w-4 h-4 shrink-0 text-subtle tint-current ${props.class ?? ""}`}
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

export function Badge(props: { text: string; tone?: "plain" | "warn" | "danger" | "ok"; class?: string }) {
  const cls = () =>
    props.tone === "warn"
      ? "bg-warn-bg text-warn"
      : props.tone === "danger"
        ? "bg-danger-bg text-danger"
        : props.tone === "ok"
          ? "bg-verified-bg text-verified"
          : "bg-surface text-muted-foreground";
  return (
    <View class={`h-5 shrink-0 flex-row items-center justify-center rounded-full px-2 ${cls()} ${props.class ?? ""}`}>
      <Text class="text-(--size-caption) font-medium leading-none tabular-nums" style={{ numberOfLines: 1 }}>
        {props.text}
      </Text>
    </View>
  );
}
