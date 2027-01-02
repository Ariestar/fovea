import { Text, View } from "nsh";
import type { JSX } from "nsh";

export const fieldClass = "w-full";
export const areaClass = "w-full";
export const dialogActionClass = "h-8 px-3";

export function Labeled(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="flex-col gap-2">
      <Text class="text-(--size-caption) font-medium text-subtle">{props.label}</Text>
      {props.children}
    </View>
  );
}
