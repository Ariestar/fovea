import { Text, View } from "nsh";
import type { JSX } from "nsh";

/** A pressable view with the app's pressed/focus look and a text child. */
export function Press(props: {
  onPress?: () => void;
  disabled?: boolean;
  testID?: string;
  label?: string;
  class?: string;
  children?: JSX.Element;
}) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.disabled ? undefined : props.onPress}
      class={`flex-row items-center justify-center rounded-[8px] active:bg-hover disabled:opacity-40 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

/** One of the prototype's restrained marks, as a text glyph. */
export function Glyph(props: { mark: string; class?: string }) {
  return <Text class={`text-[11px] text-muted-2 ${props.class ?? ""}`}>{props.mark}</Text>;
}

export function Hairline(props: { class?: string }) {
  return <View class={`h-px self-stretch bg-rule ${props.class ?? ""}`} />;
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
          : "bg-muted-2";
  return <View class={`w-[6px] h-[6px] rounded-full ${color} ${props.class ?? ""}`} />;
}

export function Meta(props: { children?: JSX.Element; class?: string }) {
  return (
    <Text class={`text-[10.5px] text-muted-2 font-mono ${props.class ?? ""}`}>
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
          : "bg-surface text-muted";
  return (
    <View class={`px-[6px] py-[1px] rounded-full ${cls}`}>
      <Text class="text-[9.5px] font-mono">{props.text}</Text>
    </View>
  );
}
