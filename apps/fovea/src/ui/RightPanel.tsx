import { effect, Scroll, signal, Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Dot, Glyph, Hairline, Press } from "./atoms";
import { EvidenceBrowser } from "./EvidenceBrowser";
import { enterMotion, transitionStyle } from "./motion";
import { FilesTab, GitTab } from "./WorkspacePanel";
import { TerminalTab } from "./TerminalPanel";
import type { FoveaStore } from "../store";

export interface RightPanelProps {
  store: FoveaStore;
  onClose: () => void;
}

type PanelTab = "context" | "files" | "git" | "terminal";

export function RightPanel(props: RightPanelProps) {
  const store = props.store;
  const expanded = signal(false);
  const tab = signal<PanelTab>("context");
  effect(() => {
    store.key();
    expanded.set(false);
  });
  const messages = () => {
    const home = store.homeId();
    const conversation = store.conversationId();
    return home && conversation ? store.messagesFor(home, conversation) : [];
  };
  const context = () => {
    const key = store.key();
    return key ? store.branchContexts()[key] ?? null : null;
  };
  const picked = () => context()?.picked ?? [];
  const visibleContext = () => {
    const all = picked();
    return expanded() ? all : all.slice(0, 4);
  };
  const run = () => store.currentRun();
  const notes = () => store.notesFor();
  const hasMessages = () => messages().length > 0;
  const hasContext = () => picked().length > 0 || (context()?.missing ?? 0) > 0;
  const empty = () => !hasMessages() && !hasContext() && !run() && notes().length === 0;

  const tabClass =
    "h-[28px] px-[9px] items-center justify-center rounded-(--radius-control) border border-transparent selected:border-rule-soft selected:bg-surface";

  return (
    <View
      class="flex-1 min-h-0 flex-col bg-canvas border-l border-rule"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <View class="h-[46px] flex-row items-center gap-[7px] px-(--space-panel) border-b border-rule-soft">
        <Glyph mark="◫" />
        <Text class="text-(--size-label) font-semibold text-ink flex-1">上下文与证据</Text>
        <Press onPress={props.onClose} label="关闭上下文" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <View class="px-(--space-panel) pt-[8px] pb-[6px] border-b border-rule-soft">
        <Tabs class="flex-row gap-[4px]" accessibilityLabel="右栏视图">
          <Tab
            testID="right-tab-context"
            selected={tab() === "context"}
            onPress={() => tab.set("context")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">Context</Text>
          </Tab>
          <Tab
            testID="right-tab-files"
            selected={tab() === "files"}
            onPress={() => tab.set("files")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">Files</Text>
          </Tab>
          <Tab
            testID="right-tab-git"
            selected={tab() === "git"}
            onPress={() => tab.set("git")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">Git</Text>
          </Tab>
          <Tab
            testID="right-tab-terminal"
            selected={tab() === "terminal"}
            onPress={() => tab.set("terminal")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">Terminal</Text>
          </Tab>
        </Tabs>
      </View>

      <If when={tab() === "context"}>
        <Scroll class="flex-1" contentClass="px-(--space-panel) py-(--space-panel)" scrollbar>
          <View class="flex-col gap-[14px]">
            <If when={empty()}>
              <Text class="text-(--size-caption) text-subtle">暂无上下文或证据。</Text>
            </If>

            <If when={hasMessages()}>
              <EvidenceBrowser store={store} messages={messages} />
            </If>

            <If when={hasContext()}>
              <If when={hasMessages()}>
                <Hairline />
              </If>
              <View class="flex-col gap-[6px]">
                <Text class="text-(--size-caption) font-semibold tracking-[0.08em] text-subtle">来源上下文</Text>
                <If when={picked().length > 0}>
                  <Text class="text-(--size-caption) text-muted-foreground leading-[1.6]">
                    来自「{context()?.parentTitle ?? ""}」的 {picked().length} 条原文，只作参考。
                  </Text>
                </If>
                <Each of={visibleContext()} key={(message) => message.id}>
                  {(message) => <ContextCard message={message} />}
                </Each>
                <If when={picked().length > 4}>
                  <Press
                    onPress={() => expanded.set(!expanded())}
                    label={expanded() ? "收起来源上下文" : "展开全部来源上下文"}
                    class="h-[22px] px-[4px] self-start"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">
                      {expanded() ? "收起" : `展开全部 ${picked().length} 条`}
                    </Text>
                  </Press>
                </If>
                <If when={(context()?.missing ?? 0) > 0}>
                  <Text class="text-(--size-caption) text-warn">
                    有 {context()?.missing} 条来源消息已不在原分支中。
                  </Text>
                </If>
              </View>
            </If>

            <If when={run()}>
              <If when={hasMessages() || hasContext()}>
                <Hairline />
              </If>
              <View class="flex-col gap-[6px]">
                <Text class="text-(--size-caption) font-semibold tracking-[0.08em] text-subtle">运行</Text>
                <View class="flex-row items-center gap-[6px]">
                  <Dot tone="run" />
                  <Text class="text-(--size-label) text-ink flex-1" style={{ numberOfLines: 1 }}>
                    {run()?.agentName ?? ""}
                  </Text>
                  <Text class="text-(--size-caption) font-mono text-subtle">
                    {run()?.status === "cancelling" ? "正在取消" : "进行中"}
                  </Text>
                </View>
                <Press
                  onPress={() => store.cancelRun()}
                  label="取消这次回复"
                  class="h-[24px] px-[8px] self-start border border-rule-soft"
                >
                  <Text class="text-(--size-label) text-ink">取消这次回复</Text>
                </Press>
              </View>
            </If>

            <If when={notes().length > 0}>
              <If when={hasMessages() || hasContext() || run()}>
                <Hairline />
              </If>
              <View class="flex-col gap-[6px]">
                <Text class="text-(--size-caption) font-semibold tracking-[0.08em] text-subtle">本机证据</Text>
                <Each of={notes()} key={(note) => note.id}>
                  {(note) => (
                    <View class="flex-row items-start gap-[6px]">
                      <Dot tone={note().kind === "cancelled" ? "idle" : "error"} class="mt-[3px]" />
                      <Text
                        class={`text-(--size-label) leading-[1.5] flex-1 ${note().kind === "cancelled" ? "text-muted-foreground" : "text-danger"}`}
                      >
                        {note().message}
                      </Text>
                    </View>
                  )}
                </Each>
                <Press
                  onPress={() => store.dismissNotes()}
                  label="清除本机记录"
                  class="h-[22px] px-[4px] self-start"
                >
                  <Text class="text-(--size-caption) text-muted-foreground">清除本机记录</Text>
                </Press>
              </View>
            </If>
          </View>
        </Scroll>
      </If>

      <If when={tab() === "files"}>
        <FilesTab store={store} />
      </If>

      <If when={tab() === "git"}>
        <GitTab store={store} />
      </If>

      <If when={tab() === "terminal"}>
        <TerminalTab store={store} />
      </If>
    </View>
  );
}

function ContextCard(props: { message: () => { id: string; role: string; text: string } }) {
  const motion = enterMotion("rise", "fast");
  return (
    <View
      class="rounded-(--radius-control) border border-rule-soft bg-card px-[8px] py-[6px]"
      style={{ ...motion.style, ...transitionStyle("background-color, border-color", "normal") }}
    >
      <Text class="text-(--size-caption) font-mono text-subtle mb-[2px]">
        {props.message().role === "user" ? "你 · 来源" : "Agent · 来源"}
      </Text>
      <Text
        class="text-(--size-label) leading-[1.6] text-muted-foreground"
        style={{ numberOfLines: 6 }}
      >
        {props.message().text}
      </Text>
    </View>
  );
}
