import { effect, signal } from "nsh";
import { Text, View } from "nsh";
import { Terminal } from "nsh/base";
import type { TerminalRef } from "nsh/base";
import type { FoveaStore, TerminalSession } from "../store";
import { Badge, Glyph, Press } from "./atoms";

/** Binds the native Terminal emulator to one daemon PTY stream. */
function TerminalPane(props: { store: FoveaStore; id: string }) {
  const store = props.store;
  const ready = signal(0);
  let term: TerminalRef | null = null;
  let consumedStart = -1;
  let consumedEnd = 0;
  let focused = false;

  effect(() => {
    ready();
    const session = store.terminals()[props.id];
    if (!term || !session) return;
    if (!focused) {
      focused = true;
      term.focus();
    }
    if (consumedStart !== session.outputStart || consumedEnd > session.outputStart + session.output.length) {
      consumedStart = session.outputStart;
      consumedEnd = session.outputStart;
      term.reset();
    }
    const end = session.outputStart + session.output.length;
    if (end > consumedEnd) {
      term.write(session.output.slice(consumedEnd - session.outputStart));
      consumedEnd = end;
    }
  });

  return (
    <View testID="terminal-view" class="flex-1 min-h-0 bg-card">
      <Terminal
        ref={(node) => {
          term = node;
          if (!node) {
            focused = false;
            return;
          }
          ready.update((value) => value + 1);
        }}
        class="flex-1 min-h-0"
        fontSize={12}
        lineHeight={1.45}
        scrollback={2000}
        accessibilityLabel="工作区终端"
        onData={(event) => store.terminalInput(props.id, event.data)}
        onResize={(event) => store.resizeTerminal(props.id, event.cols, event.rows)}
      />
    </View>
  );
}

/** Terminal tab: one or more shells inside the selected agent's workspace. */
export function TerminalTab(props: { store: FoveaStore }) {
  const store = props.store;
  const sessions = () => {
    const home = store.homeId();
    const agent = store.agent();
    return home && agent ? store.terminalsFor(home, agent.id) : [];
  };
  const active = (): TerminalSession | null => {
    const list = sessions();
    const selected = list.find((session) => session.id === store.activeTerminal());
    return selected ?? list[list.length - 1] ?? null;
  };
  const openTerminal = () => {
    const home = store.homeId();
    const agent = store.agent();
    if (home && agent) void store.startTerminal(home, agent.id);
  };
  const statusBadge = (session: TerminalSession) => {
    if (session.status === "starting") return <Badge text="启动中" tone="plain" />;
    if (session.status === "running") return <Badge text="运行中" tone="ok" />;
    if (session.status === "reconnecting") return <Badge text="重连中" tone="warn" />;
    if (session.status === "error") return <Badge text="出错" tone="danger" />;
    return (
      <Badge
        text={session.exitCode === null ? "已结束" : `已结束 · ${session.exitCode}`}
        tone={session.exitCode === 0 ? "plain" : "warn"}
      />
    );
  };

  return (
    <View class="flex-1 min-h-0 flex-col">
      <View class="flex-row items-center gap-[6px] px-(--space-panel) py-[8px] border-b border-rule-soft">
        <Glyph mark=">_" />
        <Text class="flex-1 min-w-0 text-(--size-label) font-semibold text-ink" style={{ numberOfLines: 1 }}>
          Terminal
        </Text>
        <If when={active()}>
          {statusBadge(active() as TerminalSession)}
        </If>
        <Press
          testID="terminal-new"
          label="新建终端"
          onPress={openTerminal}
          class="h-[26px] px-[7px]"
        >
          <Text class="text-(--size-caption) text-muted-foreground">新建</Text>
        </Press>
        <If when={active()}>
          <Press
            testID="terminal-close"
            label="关闭当前终端"
            onPress={() => {
              const current = active();
              if (current) store.closeTerminal(current.id);
            }}
            class="h-[26px] px-[7px]"
          >
            <Text class="text-(--size-caption) text-muted-foreground">关闭</Text>
          </Press>
        </If>
      </View>

      <If when={sessions().length > 1}>
        <View class="flex-row flex-wrap items-center gap-[4px] px-(--space-panel) py-[6px] border-b border-rule-soft">
          <Each of={sessions()} key={(session) => session.id}>
            {(session, index) => (
              <Press
                testID={`terminal-session-${index()}`}
                label={`切换到 Shell ${index() + 1}`}
                onPress={() => store.selectTerminal(session().id)}
                class={`h-[24px] px-[7px] rounded-(--radius-control) border ${
                  active()?.id === session().id ? "border-rule bg-surface" : "border-transparent"
                }`}
              >
                <Text class="text-(--size-caption) text-muted-foreground">
                  Shell {index() + 1}
                </Text>
              </Press>
            )}
          </Each>
        </View>
      </If>

      <If when={active()?.error}>
        <Text class="px-(--space-panel) py-[6px] text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
          {active()?.error ?? ""}
        </Text>
      </If>

      <If when={!store.agent()}>
        <View class="flex-1 items-center justify-center px-(--space-panel)">
          <Text class="text-(--size-caption) text-subtle text-center leading-[1.6]">
            选择 Agent 后可在其工作目录中打开终端。
          </Text>
        </View>
      </If>

      <If
        when={active()}
        else={
          <If when={store.agent()}>
            <View class="flex-1 flex-col items-center justify-center gap-[10px] px-(--space-panel)">
              <Glyph mark=">_" />
              <Text class="text-(--size-caption) text-subtle text-center leading-[1.6]">
                在所选 Agent 的工作目录中运行 Shell，输入输出只属于当前连接。
              </Text>
              <Press
                testID="terminal-open"
                label="打开终端"
                onPress={openTerminal}
                class="h-[30px] px-[10px] border border-rule-soft rounded-(--radius-control) bg-card"
              >
                <Text class="text-(--size-label) text-ink">打开终端</Text>
              </Press>
            </View>
          </If>
        }
      >
        <TerminalPane store={store} id={active()?.id ?? ""} />
      </If>
    </View>
  );
}
