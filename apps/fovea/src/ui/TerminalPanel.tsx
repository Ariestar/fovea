import { effect, Scroll, signal, Text, View } from "nsh";
import { Terminal } from "nsh/base";
import { Input, ResizablePanel, ResizablePanelGroup } from "nsh-ui";
import type { TerminalRef } from "nsh/base";
import type { FoveaStore, TerminalSession } from "../store";
import { Badge, Glyph, hint, IconButton, Press } from "./atoms";
import { t } from "nsh/i18n";
import { enterMotion } from "./motion";

/** Binds the native Terminal emulator to one daemon PTY stream. */
function TerminalPane(props: { store: FoveaStore; id: string; focusRequest?: number; testID?: string }) {
  const store = props.store;
  const ready = signal(0);
  let term: TerminalRef | null = null;
  let consumedStart = -1;
  let consumedEnd = 0;
  let renderedId: string | null = null;
  let lastFocus: number | undefined;

  effect(() => {
    ready();
    const session = store.terminals()[props.id];
    if (!term || !session) return;
    if (renderedId !== session.id) {
      renderedId = session.id;
      consumedStart = -1;
      lastFocus = undefined;
    }
    if (lastFocus !== props.focusRequest) {
      lastFocus = props.focusRequest;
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
            renderedId = null;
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
    const home = store.workspaceId();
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
  const focusRequest = signal(0);
  const editing = signal<string | null>(null);
  const draft = signal("");
  const closing = signal<string | null>(null);
  const title = (id: string) => store.terminals()[id]?.tabTitle ?? "";
  const focusShell = () => focusRequest.update((n) => n + 1);
  const rename = (id: string) => {
    store.selectTerminal(id);
    draft.set(title(id));
    editing.set(id);
  };
  const finishRename = (id: string, value?: string) => {
    if (editing() !== id) return;
    editing.set(null);
    if (value !== undefined) store.terminalRuntime.renameTerminal(id, value);
  };
  const requestClose = (session: TerminalSession) => {
    if (session.status === "exited" || session.status === "error") store.closeTerminal(session.id);
    else closing.set(session.id);
  };
  effect(() => {
    const id = active()?.id;
    if (closing() && closing() !== id) closing.set(null);
    if (editing() && editing() !== id) editing.set(null);
  });
  const openTerminal = () => {
    const home = store.workspaceId();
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
        <View class="flex-row items-center gap-1.5 px-(--space-panel) py-2 border-b border-rule-soft">
          <Scroll horizontal class="flex-1 min-w-0 h-[30px]" contentClass="flex-row items-center gap-1">
            <Each of={sessions()} key={(session) => session.id}>
              {(session, index) => (
                <If when={editing() === session().id} else={
                  <View
                    class="shrink-0 rounded-(--radius-control) data-dragging:opacity-50 data-drag-over:bg-hover"
                    dragValue={session().id}
                    canDrop={(value) => sessions().some((item) => item.id === value && item.id !== session().id)}
                    onDrop={({ value }) => {
                      if (typeof value === "string") store.terminalRuntime.moveTerminal(value, session().id);
                    }}
                    onAuxClick={(event) => {
                      if (event.button === "middle") requestClose(session());
                    }}
                    captureKeys={["f2", "alt+left", "alt+right"]}
                    onKeyDown={({ key, modifiers }) => {
                      if (key === "F2") rename(session().id);
                      if (!modifiers.alt || (key !== "ArrowLeft" && key !== "ArrowRight")) return;
                      const target = sessions()[index() + (key === "ArrowLeft" ? -1 : 1)];
                      if (target) store.terminalRuntime.moveTerminal(session().id, target.id);
                    }}
                  >
                    <Press
                      testID={`terminal-session-${index()}`}
                      label={title(session().id)}
                      tooltip={hint(t("terminalTabs.hint"))}
                      selected={active()?.id === session().id}
                      onPress={(event) => {
                        if (event?.clickCount === 2) rename(session().id);
                        else {
                          store.selectTerminal(session().id);
                          focusShell();
                        }
                      }}
                      class={`shrink-0 h-[26px] px-2 gap-1 ${active()?.id === session().id ? "bg-surface-2" : ""}`}
                    >
                      <Glyph mark=">_" />
                      <Text class="max-w-[144px] text-(--size-caption) text-ink" style={{ numberOfLines: 1 }}>
                        {title(session().id)}
                      </Text>
                    </Press>
                  </View>
                }>
                  <Input
                    testID="terminal-rename-input" accessibilityLabel={t("terminalTabs.rename")}
                    autoFocus selectTextOnFocus autoCorrect={false} autoCapitalize="none"
                    value={draft()} onChange={({ value }) => draft.set(value)}
                    onSubmit={({ value }) => { finishRename(session().id, value); focusShell(); }}
                    onBlur={() => finishRename(session().id, draft())}
                    onKeyPress={({ key }) => {
                      if (key === "Escape") { finishRename(session().id); focusShell(); }
                    }}
                    class="w-[132px] h-[26px] px-1.5 text-(--size-caption) text-ink"
                  />
                </If>
              )}
            </Each>
          </Scroll>
          {statusBadge(active() as TerminalSession)}
          <IconButton small testID="terminal-rename" mark="pencil" label={t("terminalTabs.rename")}
            onPress={() => { const current = active(); if (current) rename(current.id); }} />
          <IconButton small testID="terminal-split-toggle" mark="split"
            label={showSplit() ? t("terminal.unsplit") : t("terminal.split")}
            selected={showSplit()} disabled={sessions().length < 2} onPress={() => split.set(!split())} />
          <IconButton small testID="terminal-new" mark="＋" label={t("terminal.new")} onPress={openTerminal} />
          <IconButton small testID="terminal-close" mark="×" label={t("terminal.close")} onPress={() => {
            const current = active();
            if (current) requestClose(current);
          }} />
        </View>
        <If when={closing() && closing() === active()?.id}>
          <View class="flex-col gap-1.5 px-(--space-panel) py-2 bg-surface-2"
            captureKeys={["escape"]} onKeyDown={({ key }) => {
              if (key === "Escape") { closing.set(null); focusShell(); }
            }}>
            <Text accessibilityLiveRegion="assertive" class="text-(--size-label) text-ink">
              {t("terminalTabs.warning", { name: title(closing() ?? "") })}
            </Text>
            <View class="flex-row items-center justify-end gap-1.5">
              <Press testID="terminal-close-cancel" label={t("common.cancel")} variant="ghost" size="xs"
                onPress={() => { closing.set(null); focusShell(); }}>
                <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
              </Press>
              <Press testID="terminal-close-confirm" label={t("terminalTabs.stop")} variant="danger" size="xs"
                onPress={() => {
                  const id = closing();
                  closing.set(null);
                  if (id && id === active()?.id) store.closeTerminal(id);
                }}>
                <Text class="text-(--size-caption) font-medium">{t("terminalTabs.stop")}</Text>
              </Press>
            </View>
          </View>
        </If>
      </If>

      <If when={active()?.error}>
        <Text class="px-(--space-panel) py-1.5 text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
          {active()?.error ?? ""}
        </Text>
      </If>

      <If
        when={active()}
        else={
          <If
            when={store.agent()}
            else={
              <View class="flex-1 items-center justify-center px-5">
                <Text class="text-center text-(--size-caption) text-subtle">{t("composer.noAgent")}</Text>
              </View>
            }
          >
            <View class="flex-1 flex-col items-center justify-center px-5">
              <View class="w-full max-w-[268px] flex-col items-center gap-3 px-5 py-5">
                <View class="w-[38px] h-[38px] items-center justify-center rounded-(--radius-inner) bg-surface-2">
                  <Glyph mark=">_" class="text-ink" style={{ width: 18, height: 18 }} />
                </View>
                <Text class="text-(--size-body) font-medium text-ink">{t("terminal.openTitle")}</Text>
                <Press variant="primary"
                  testID="terminal-open"
                  label={t("terminal.open")}
                  onPress={openTerminal}
                  class="mt-0.5"
                >
                  <Text class="text-(--size-label) font-medium">{t("terminal.open")}</Text>
                </Press>
              </View>
            </View>
          </If>
        }
      >
        <If when={showSplit()} else={<TerminalPane store={store} id={active()?.id ?? ""} focusRequest={focusRequest()} />}>
          <View testID="terminal-split" class="flex-1 min-h-0">
            <ResizablePanelGroup
              axis="vertical"
              class="flex-1 min-h-0"
              handleAccessibilityLabel={t("terminal.split")}
            >
              <ResizablePanel minSize={60}>
                <TerminalPane store={store} id={active()?.id ?? ""} focusRequest={focusRequest()} />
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
