import { reduceMotion, signal, Text } from "nsh";
import { Input } from "nsh-ui";
import { Press } from "./atoms";
import { transitionStyle } from "./motion";

/** Click-to-edit title used by branch/thread surfaces; never opens a modal card. */
export function InlineTitle(props: {
  value: () => string;
  label: string;
  testID?: string;
  inputTestID?: string;
  triggerClass?: string;
  inputClass?: string;
  numberOfLines?: number;
  /** Called when editing begins, so callers can capture the target identity. */
  onStart?: () => void;
  onSave: (title: string) => Promise<boolean | void> | boolean | void;
}) {
  const editing = signal(false);
  const saving = signal(false);
  const draft = signal("");

  const start = () => {
    if (saving()) return;
    props.onStart?.();
    draft.set(props.value());
    editing.set(true);
  };
  const cancel = () => {
    if (saving()) return;
    editing.set(false);
    draft.set(props.value());
  };
  const commit = async (value?: string) => {
    if (!editing() || saving()) return;
    const next = (value ?? draft()).trim();
    if (!next) {
      cancel();
      return;
    }
    if (next === props.value()) {
      editing.set(false);
      return;
    }
    saving.set(true);
    const ok = await props.onSave(next);
    saving.set(false);
    if (ok !== false) {
      editing.set(false);
    }
  };

  return (
    <If
      when={editing()}
      else={
        <Press
          testID={props.testID}
          label={props.label}
          onPress={start}
          class={props.triggerClass ?? "h-[32px] max-w-full shrink min-w-0 px-[5px] rounded-(--radius-control) hover:bg-hover/60"}
          style={transitionStyle("background-color", "fast")}
        >
          <Text
            class="shrink min-w-0 text-(--size-body) font-semibold text-ink"
            style={{ numberOfLines: props.numberOfLines ?? 1 }}
          >
            {props.value()}
          </Text>
        </Press>
      }
    >
      <Input
        testID={props.inputTestID}
        accessibilityLabel={props.label}
        value={draft()}
        onChange={(event) => draft.set(event.value)}
        onSubmit={(event) => void commit(event.value)}
        onBlur={() => void commit()}
        onKeyPress={(event) => {
          if (event.key === "Escape") cancel();
        }}
        autoFocus
        selectTextOnFocus
        autoCapitalize="none"
        autoCorrect={false}
        variant="unstyled"
        size="md"
        class={props.inputClass ?? "h-[32px] w-full min-w-[120px] max-w-[360px] px-[5px] text-(--size-body) font-semibold text-ink"}
      />
    </If>
  );
}
