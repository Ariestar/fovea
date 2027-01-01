import { Text, View } from "nsh";
import type { JSX } from "nsh";
import { Select, Switch } from "nsh-ui";
import { Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { MorphSource, openMorphPage } from "./Morph";

export interface Choice {
  value: string;
  title: string;
}

/** Shared row geometry for grouped settings and workbench lists. */
export function Row(props: {
  testID?: string;
  class?: string;
  children?: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      class={`min-h-14 flex-row items-center gap-4 px-4 py-3 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

/** One option inside a popover or dropdown list. */
export function MenuRow(props: {
  label: string;
  testID?: string;
  selected?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  class?: string;
  children?: JSX.Element;
}) {
  return (
    <Press
      row
      testID={props.testID}
      label={props.label}
      selected={props.selected}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`min-h-9 w-full shrink-0 justify-start gap-2 rounded-(--radius-control) px-2 py-1.5 ${
        props.selected ? "bg-selection" : ""
      } ${props.class ?? ""}`}
      style={transitionStyle("background-color", "fast")}
    >
      {props.children}
      <If when={props.selected !== undefined}>
        <View class="ml-auto w-4 shrink-0 items-center justify-center">
          <If when={props.selected}><Glyph mark="check" class="text-ink" /></If>
        </View>
      </If>
    </Press>
  );
}

/** Native Select with the one shared trigger, popup and row treatment. */
export function SelectField(props: {
  testID?: string;
  label: string;
  value: string;
  items: Choice[];
  onChange: (value: string) => void;
}) {
  return (
    <Select
      triggerTestID={props.testID}
      accessibilityLabel={props.label}
      items={props.items}
      value={props.value}
      size="md"
      valueClass="text-(--size-label) text-ink"
      class="w-[184px] shrink-0"
      triggerClass="bg-card border border-rule-soft rounded-(--radius-control)"
      renderItem={(entry) => (
        <Text
          testID={props.testID ? `${props.testID}-option-${entry.value}` : undefined}
          class="flex-1 min-w-0 text-(--size-label) text-ink truncate"
        >
          {entry.title}
        </Text>
      )}
      onChange={(event) => {
        if (event.value !== null) props.onChange(event.value);
      }}
    />
  );
}

/** Label + row description for grouped preferences. */
export function RowLabel(props: { title: string; description?: string }) {
  return (
    <View class="flex-1 min-w-0 flex-col gap-1">
      <Text class="text-(--size-body) font-medium text-ink">
        {props.title}
      </Text>
      <If when={props.description}>
        <Text class="text-(--size-caption) leading-[1.5] text-muted-foreground">
          {props.description ?? ""}
        </Text>
      </If>
    </View>
  );
}

/** Label + native selection row shared by all preference surfaces. */
export function SettingChoice(props: {
  testID?: string;
  label: string;
  description?: string;
  value: string;
  items: Choice[];
  onChange: (value: string) => void;
}) {
  return (
    <Row>
      <RowLabel title={props.label} description={props.description} />
      <SelectField {...props} />
    </Row>
  );
}

/** Immediate boolean preference. */
export function ToggleRow(props: {
  testID: string;
  label: string;
  description?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <Row>
      <RowLabel title={props.label} description={props.description} />
      <Switch
        testID={props.testID}
        accessibilityLabel={props.label}
        checked={props.checked}
        size="sm"
        onChange={(event) => props.onChange(event.checked)}
      />
    </Row>
  );
}

/** Read-only value in a settings group. */
export function InfoRow(props: {
  label: string;
  description?: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <Row>
      <RowLabel title={props.label} description={props.description} />
      <Text
        class={`min-w-0 max-w-[60%] text-right text-(--size-label) text-ink ${props.mono ? "font-mono text-(--size-caption)" : ""}`}
        style={{ numberOfLines: 2 }}
      >
        {props.value}
      </Text>
    </Row>
  );
}

/** Action row with one trailing button. */
export function ActionRow(props: {
  testID: string;
  label: string;
  description?: string;
  action: string;
  disabled?: boolean;
  tone?: "plain" | "danger";
  morphKey?: string;
  onPress: () => void;
}) {
  const button = (onPress: () => void) => (
    <Press
      testID={props.testID}
      label={props.label}
      variant="outline"
      size="xs"
      onPress={onPress}
      disabled={props.disabled}
      class="shrink-0"
    >
      <Text
        class={`text-(--size-label) ${props.tone === "danger" ? "text-danger" : "text-ink"}`}
      >
        {props.action}
      </Text>
    </Press>
  );
  return (
    <Row>
      <RowLabel title={props.label} description={props.description} />
      {props.morphKey
        ? (
          <MorphSource id={props.morphKey} class="shrink-0 flex-row items-center">
            {button(() => openMorphPage(props.morphKey!, props.onPress))}
          </MorphSource>
        )
        : button(props.onPress)}
    </Row>
  );
}
