import { Text, View } from "nsh";
import { Select } from "nsh-ui";

export interface Choice {
  value: string;
  title: string;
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

/** Label + native selection row shared by all preference surfaces. */
export function SettingChoice(props: {
  testID?: string;
  label: string;
  value: string;
  items: Choice[];
  onChange: (value: string) => void;
}) {
  return (
    <View class="min-h-[54px] flex-row items-center justify-between gap-[12px] py-[14px] border-b border-rule-soft last:border-b-0">
      <Text class="flex-1 min-w-0 text-(--size-body) text-ink">{props.label}</Text>
      <SelectField {...props} />
    </View>
  );
}
