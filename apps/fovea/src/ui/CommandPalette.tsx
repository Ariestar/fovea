import { keymap, Scroll, signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { filterCommands, firstEnabledIndex } from "./commands";
import type { PaletteCommand } from "./commands";

/** Native command palette: search, arrow/Enter navigation, real Shell actions only. */
export function CommandPalette(props: {
  commands: () => PaletteCommand[];
  onClose: () => void;
}) {
  const query = signal("");
  const list = () => filterCommands(props.commands(), query());
  const initial = firstEnabledIndex(list());
  const activeIndex = signal(initial >= 0 ? initial : 0);
  let executed = false;

  const currentIndex = () => {
    const items = list();
    if (items.length === 0) return -1;
    const index = activeIndex();
    if (index >= 0 && index < items.length && !items[index].disabled) return index;
    return firstEnabledIndex(items);
  };
  const move = (delta: number) => {
    const items = list();
    const current = currentIndex();
    if (current < 0) return;
    let next = current + delta;
    while (next >= 0 && next < items.length && items[next].disabled) next += delta;
    if (next >= 0 && next < items.length) activeIndex.set(next);
  };
  const execute = (command: PaletteCommand) => {
    if (executed || command.disabled) return;
    executed = true;
    props.onClose();
    command.run();
  };
  const executeActive = () => {
    const items = list();
    const index = currentIndex();
    if (index >= 0) execute(items[index]);
  };
  const updateQuery = (value: string) => {
    query.set(value);
    const index = firstEnabledIndex(filterCommands(props.commands(), value));
    activeIndex.set(index >= 0 ? index : 0);
  };

  keymap.bind(
    {
      down: () => move(1),
      up: () => move(-1),
      enter: executeActive,
    },
    { when: "always" },
  );

  return (
    <Dialog
      animation="fade"
      testID="command-palette"
      style={transitionStyle("background-color, border-color", "normal")}
      open
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      accessibilityLabel="Command palette"
      accessibilityDescription="搜索并执行应用内命令。"
      class="w-[92%] max-w-[520px] m-auto shrink rounded-(--radius-panel) border border-rule bg-card overflow-hidden"
      backdropClass="bg-scrim/30"
    >
      <View class="flex-row items-center gap-[8px] px-[13px] py-[11px] border-b border-rule-soft">
        <Glyph mark="⌕" />
        <Input
          testID="command-input"
          accessibilityLabel="搜索命令"
          value={query()}
          onChange={(event) => updateQuery(event.value)}
          onSubmit={() => executeActive()}
          placeholder="Search…"
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          class="flex-1 min-w-0 bg-card text-(--size-label) text-ink placeholder:text-subtle caret-ink"
          scrollbar={false}
        />
        <View class="h-[20px] px-[5px] rounded-[5px] border border-rule-soft bg-surface items-center justify-center">
          <Text class="text-(--size-caption) font-mono text-subtle">esc</Text>
        </View>
      </View>
      <Scroll class="max-h-[320px]" contentClass="p-[6px]">
        <If
          when={list().length > 0}
          else={
            <Text
              testID="command-empty"
              class="py-[18px] text-center text-(--size-label) text-muted-foreground"
            >
              No matches
            </Text>
          }
        >
          <View class="flex-col gap-[1px]">
            <Each of={list()} key={(command) => command.id}>
              {(command, index) => {
                const active = () => index() === currentIndex();
                return (
                  <Press
                    testID={`command-${command().id}`}
                    label={command().label}
                    disabled={command().disabled}
                    onPress={() => execute(command())}
                    class={`w-full min-h-[36px] px-[9px] py-[8px] justify-start gap-[8px] rounded-(--radius-control) ${
                      active() ? "bg-surface" : ""
                    } ${command().disabled ? "opacity-40" : ""}`}
                  >
                    <If when={command().icon}>
                      <Glyph mark={command().icon ?? ""} />
                    </If>
                    <Text
                      class="flex-1 min-w-0 text-(--size-label) text-ink"
                      style={{ numberOfLines: 1 }}
                    >
                      {command().label}
                    </Text>
                    <If when={command().hint}>
                      <Text class="shrink text-(--size-caption) font-mono text-subtle">
                        {command().hint ?? ""}
                      </Text>
                    </If>
                  </Press>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>
    </Dialog>
  );
}
