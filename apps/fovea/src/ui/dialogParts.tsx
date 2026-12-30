import { Text, View } from "nsh";
import type { JSX } from "nsh";

export const fieldClass = "w-full";
export const areaClass = "w-full";
export const dialogActionClass = "h-[32px] px-[12px]";

export function Labeled(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="flex-col gap-[6px]">
      <Text class="text-(--size-label) font-medium text-muted-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}
