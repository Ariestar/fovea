import { effect, signal } from "nsh";
import { Text, View } from "nsh";
import { Terminal } from "nsh/base";
import { ResizablePanel, ResizablePanelGroup } from "nsh-ui";
import type { TerminalRef } from "nsh/base";
import type { FoveaStore, TerminalSession } from "../store";
import { Badge, Glyph, Press } from "./atoms";
import { t } from "nsh/i18n";
import { enterMotion } from "./motion";

/** Binds the native Terminal emulator to one daemon PTY stream. */
function TerminalPane(props: { store: FoveaStore; id: string; testID?: string }) {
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
    <View testID={props.testID ?? "terminal-view"} class="flex-1 min-h-0 bg-card">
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
        accessibilityLabel={t("terminal.title")}
        onData={(event) => store.terminalInput(props.id, event.data)}
        onResize={(event) => store.resizeTerminal(props.id, event.cols, event.rows)}
      />
    </View>
  );
}

/** Terminal tab: one or more shells inside the selected agent's workspace. */
export function TerminalTab(props: { store: FoveaStore }) {
  const store = props.store;
  const motion = enterMotion("rise", "fast");
  const split = signal(false);
  const sessions = () => {
    const home = store.homeId();
    const agent = store.agent();
    const scope = store.terminalScopeKey();
    return home && agent && scope ? store.terminalsFor(home, agent.id, scope) : [];
  };
  const active = (): TerminalSession | null => {
    const list = sessions();
    const selected = list.find((session) => session.id === store.activeTerminal());
    return selected ?? list[list.length - 1] ?? null;
  };
  const secondary = (): TerminalSession | null => {
    const list = sessions();
    const current = active();
    return list.find((session) => session.id !== current?.id) ?? null;
  };
  const showSplit = () => split() && secondary() !== null;
  const openTerminal = () => {
    const home = store.homeId();
    const agent = store.agent();
    if (home && agent) void store.startTerminal(home, agent.id);
  };
  const statusBadge = (session: TerminalSession) => {
    if (session.status === "starting") return <Badge text={t("terminal.starting")} tone="plain" />;
    if (session.status === "running") return <Badge text={t("terminal.running")} tone="ok" />;
    if (session.status === "reconnecting") return <Badge text={t("terminal.reconnecting")} tone="warn" />;
    if (session.status === "error") return <Badge text={t("terminal.error")} tone="danger" />;
    return (
      <Badge
        text={session.exitCode === null ? t("terminal.ended") : `${t("terminal.ended")} · ${session.exitCode}`}
        tone={session.exitCode === 0 ? "plain" : "warn"}
      />
    );
  };

  return (
    <View class="flex-1 min-h-0 flex-col" style={motion.style}>
      <If when={active()}>
        <View class="flex-row items-center gap-[6px] px-(--space-panel) py-[8px] border-b border-rule-soft">
          <Glyph mark=">_" class="text-muted-foreground" />
          <View class="flex-1" />
          {statusBadge(active() as TerminalSession)}
          <Press
            testID="terminal-split-toggle"
            label={t("terminal.split")}
            selected={showSplit()}
            disabled={sessions().length < 2}
            onPress={() => split.set(!split())}
            class="h-[26px] px-[7px]"
          >
            <Text class="text-(--size-caption) text-muted-foreground">
              {showSplit() ? t("terminal.unsplit") : t("terminal.split")}
            </Text>
          </Press>
          <Press
            testID="terminal-new"
            label={t("terminal.new")}
            onPress={openTerminal}
            class="h-[26px] px-[7px]"
          >
            <Text class="text-(--size-caption) text-muted-foreground">{t("terminal.newShort")}</Text>
          </Press>
          <Press
            testID="terminal-close"
            label={t("terminal.close")}
            onPress={() => {
              const current = active();
              if (current) store.closeTerminal(current.id);
            }}
            class="h-[26px] px-[7px]"
          >
            <Text class="text-(--size-caption) text-muted-foreground">{t("terminal.closeShort")}</Text>
          </Press>
        </View>
      </If>

      <If when={sessions().length > 1}>
        <View class="flex-row flex-wrap items-center gap-[4px] px-(--space-panel) py-[6px] border-b border-rule-soft">
          <Each of={sessions()} key={(session) => session.id}>
            {(session, index) => (
              <Press
                testID={`terminal-session-${index()}`}
                label={`Shell ${index() + 1}`}
                selected={active()?.id === session().id}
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

      <If
        when={active()}
        else={
          <If when={store.agent()}>
            <View class="flex-1 flex-col items-center justify-center px-[20px]">
              <View class="w-full max-w-[268px] flex-col items-center gap-[12px] px-[20px] py-[20px]">
                <View class="w-[38px] h-[38px] items-center justify-center rounded-(--radius-inner) bg-surface-2">
                  <Glyph mark=">_" class="text-ink" style={{ width: 18, height: 18 }} />
                </View>
                <Text class="text-(--size-body) font-medium text-ink">{t("terminal.openTitle")}</Text>
                <Press
                  testID="terminal-open"
                  label={t("terminal.open")}
                  onPress={openTerminal}
                  class="mt-[2px] h-[30px] px-[14px] rounded-(--radius-control) bg-ink"
                >
                  <Text class="text-(--size-caption) text-background font-medium">{t("terminal.open")}</Text>
                </Press>
              </View>
            </View>
          </If>
        }
      >
        <If when={showSplit()} else={<TerminalPane store={store} id={active()?.id ?? ""} />}>
          <View testID="terminal-split" class="flex-1 min-h-0">
            <ResizablePanelGroup
              axis="vertical"
              class="flex-1 min-h-0"
              handleAccessibilityLabel={t("terminal.split")}
            >
              <ResizablePanel minSize={60}>
                <TerminalPane store={store} id={active()?.id ?? ""} />
              </ResizablePanel>
              <ResizablePanel minSize={60}>
                <TerminalPane store={store} id={secondary()?.id ?? ""} testID="terminal-view-secondary" />
              </ResizablePanel>
            </ResizablePanelGroup>
          </View>
        </If>
      </If>
    </View>
  );
}
