import { Text, View } from "nsh";
import type { JSX } from "nsh";
import { Glyph } from "./atoms";
import type { IconName } from "./atoms";

/** Section label + grouped surface. The section heading owns the group; rows inside stay flat. */
export function SectionGroup(props: {
  title?: string;
  count?: string;
  action?: JSX.Element;
  testID?: string;
  class?: string;
  children?: JSX.Element;
}) {
  return (
    <View testID={props.testID} class={`flex-col gap-2 ${props.class ?? ""}`}>
      <If when={props.title || props.action}>
        <View class="min-h-6 flex-row items-center gap-2">
          <If when={props.title}>
            <Text role="header" class="flex-1 min-w-0 text-(--size-label) font-medium text-muted-foreground">
              {props.title}
            </Text>
          </If>
          <If when={props.count}>
            <Text class="text-(--size-caption) tabular-nums text-subtle">{props.count}</Text>
          </If>
          {props.action}
        </View>
      </If>
      <View class="flex-col overflow-hidden rounded-(--radius-panel) border border-rule-soft bg-card">
        {props.children}
      </View>
    </View>
  );
}

/** The one page title block used by full-page surfaces. */
export function PageHeader(props: {
  mark: IconName;
  title: string;
  meta?: string;
  actions?: JSX.Element;
  class?: string;
}) {
  return (
    <View class={`flex-row items-center gap-3 ${props.class ?? ""}`}>
      <View class="w-6 h-6 shrink-0 items-center justify-center">
        <Glyph mark={props.mark} class="text-muted-foreground" style={{ width: 22, height: 22 }} />
      </View>
      <View class="flex-1 min-w-0 flex-col gap-1">
        <Text
          role="header"
          accessibilityLevel={1}
          class="text-(--size-heading) font-semibold leading-[1.25] text-ink"
          style={{ numberOfLines: 1 }}
        >
          {props.title}
        </Text>
        <If when={props.meta}>
          <Text class="text-(--size-label) leading-[1.5] text-muted-foreground">
            {props.meta ?? ""}
          </Text>
        </If>
      </View>
      {props.actions}
    </View>
  );
}

/** Shown when a region has no content. Carries one actionable next step, not explanatory copy. */
export function EmptyState(props: {
  mark: IconName;
  title: string;
  text?: string;
  action?: JSX.Element;
  testID?: string;
  class?: string;
}) {
  return (
    <View
      testID={props.testID}
      class={`flex-1 items-center justify-center gap-3 px-6 py-8 ${props.class ?? ""}`}
    >
      <View class="w-11 h-11 items-center justify-center rounded-full border border-rule-soft bg-surface">
        <Glyph mark={props.mark} class="text-subtle" />
      </View>
      <Text role="header" class="text-center text-(--size-title) font-semibold text-ink">
        {props.title}
      </Text>
      <If when={props.text}>
        <Text class="max-w-[320px] text-center text-(--size-label) leading-[1.5] text-muted-foreground">
          {props.text ?? ""}
        </Text>
      </If>
      {props.action}
    </View>
  );
}

/** Small overline label used above groups in dense chrome. */
export function Label(props: { children?: JSX.Element; class?: string }) {
  return (
    <Text class={`text-(--size-caption) font-medium text-subtle ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}
