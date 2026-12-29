import { Text, View } from "nsh";
import type { JSX } from "nsh";

/** Shared dialog geometry used by every modal form. */
export const dialogClass =
  "w-[92%] m-auto shrink rounded-(--radius-panel) border border-rule bg-card p-[14px] gap-[10px]";
export const fieldClass =
  "h-[34px] px-[9px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-label) text-ink";
export const areaClass =
  "w-full px-[9px] py-[7px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-label) leading-[1.6] text-ink";
export const dialogActionClass = "h-[30px] px-[10px]";

export function Labeled(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="flex-col gap-[4px]">
      <Text class="text-(--size-caption) font-mono text-subtle">{props.label}</Text>
      {props.children}
    </View>
  );
}
