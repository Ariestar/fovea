import { Scroll, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import type { FoveaStore } from "../store";

/**
 * A real overview of the current Home's work graph: branches, their origins,
 * active runs, local errors and the attention count. It reads the same store
 * as the sidebar; it does not invent projects, PRs or verification results.
 */
export function Worktree(props: {
  store: FoveaStore;
  onClose: () => void;
  onSelect: (conversationId: string) => void;
}) {
  const store = props.store;
  const rows = () => store.tree();
  const running = () =>
    rows().filter((node) => store.runFor(node.conversation.id)).length;
  const needs = () => store.attention()?.needsHuman.length ?? 0;
  const parked = () => store.stash().length;
  const activeId = () => store.conversationId();

  const stats = () => [
    { id: "branches", label: "Branches", value: rows().length, tone: "text-ink" },
    { id: "running", label: "Running", value: running(), tone: running() > 0 ? "text-verified" : "text-ink" },
    { id: "needs", label: "Needs you", value: needs(), tone: needs() > 0 ? "text-warn" : "text-ink" },
    { id: "parked", label: "Parked", value: parked(), tone: "text-ink" },
  ];

  return (
    <Dialog
      animation="fade"
      testID="worktree-overlay"
      style={transitionStyle("background-color, border-color", "normal")}
      open
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      accessibilityLabel="Worktree"
      accessibilityDescription="当前 Home 的分支、运行和注意力概览。"
      class="w-[92%] max-w-[720px] m-auto shrink rounded-(--radius-panel) border border-rule bg-card overflow-hidden"
      backdropClass="bg-scrim/30"
    >
      <View class="flex-row items-center gap-[9px] px-[18px] py-[14px] border-b border-rule-soft">
        <Glyph mark="⑃" class="text-ink" />
        <Text class="text-(--size-title) font-semibold text-ink">Worktree</Text>
        <Text class="flex-1 shrink min-w-0 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
          {store.home()?.name ?? ""}
        </Text>
        <Press
          onPress={props.onClose}
          testID="worktree-close"
          label="关闭 Worktree"
          class="w-[28px] h-[28px]"
        >
          <Glyph mark="×" />
        </Press>
      </View>

      <View class="flex-row border-b border-rule-soft bg-surface/50">
        <Each of={stats()} key={(item) => item.id}>
          {(item, index) => (
            <View
              testID={`worktree-stat-${item().id}`}
              class={`flex-1 min-w-0 px-[16px] py-[10px] flex-col gap-[2px] ${
                index() < stats().length - 1 ? "border-r border-rule-soft" : ""
              }`}
            >
              <Text class="text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                {item().label}
              </Text>
              <Text class={`text-(--size-title) font-semibold ${item().tone}`}>
                {String(item().value)}
              </Text>
            </View>
          )}
        </Each>
      </View>

      <Scroll class="max-h-[420px]" contentClass="p-[8px]">
        <If
          when={rows().length > 0}
          else={
            <Text class="py-[28px] text-center text-(--size-label) text-muted-foreground">
              {store.connection() === "online" ? "这个 Home 还没有分支。" : "连接后查看分支。"}
            </Text>
          }
        >
          <View class="flex-col gap-[2px]">
            <Each of={rows()} key={(node) => node.conversation.id}>
              {(node) => {
                const conversation = () => node().conversation;
                const active = () => activeId() === conversation().id;
                const run = () => store.runFor(conversation().id);
                const errors = () =>
                  store.notesFor(conversation().id).filter(
                    (note) => note.kind === "error" || note.kind === "disconnected",
                  ).length;
                const unseen = () => store.unseenCount(conversation());
                return (
                  <Press
                    testID={`worktree-row-${conversation().id}`}
                    label={`打开分支：${conversation().title}`}
                    onPress={() => {
                      props.onSelect(conversation().id);
                      props.onClose();
                    }}
                    class={`w-full min-h-[48px] px-[10px] py-[8px] justify-start gap-[9px] rounded-(--radius-control) border ${
                      active() ? "border-ring bg-surface" : "border-transparent"
                    }`}
                    style={transitionStyle("background-color, border-color", "fast")}
                  >
                    <View
                      class="flex-row items-center flex-1 min-w-0"
                      style={{ paddingLeft: Math.min(node().depth, 6) * 18 }}
                    >
                      <Dot
                        tone={errors() > 0 ? "error" : run() ? "run" : active() ? "ok" : "idle"}
                        class={active() || run() ? "" : "opacity-60"}
                      />
                      <View class="ml-[9px] flex-col flex-1 min-w-0 gap-[2px]">
                        <Text
                          class={`text-(--size-label) ${active() ? "font-semibold" : "font-medium"} text-ink`}
                          style={{ numberOfLines: 1 }}
                        >
                          {conversation().title}
                        </Text>
                        <Text class="text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                          {node().parentTitle ? `承自 ${node().parentTitle}` : "根分支"}
                          {conversation().contextMessageIds.length > 0
                            ? ` · 上下文 ${conversation().contextMessageIds.length} 条`
                            : ""}
                        </Text>
                      </View>
                    </View>
                    <View class="flex-row items-center gap-[6px] shrink-0">
                      <If when={run()}>
                        <Badge text={run()?.agentName ?? "运行中"} tone="ok" />
                      </If>
                      <If when={errors() > 0}>
                        <Badge text={`${errors()} issue`} tone="danger" />
                      </If>
                      <If when={unseen() > 0 && !active()}>
                        <Text class="text-(--size-caption) font-mono text-subtle">{String(unseen())}</Text>
                      </If>
                      <Glyph mark="›" />
                    </View>
                  </Press>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>

      <View class="flex-row items-center gap-[6px] px-[18px] py-[10px] border-t border-rule-soft bg-surface/30">
        <Glyph mark="◇" />
        <Text class="text-(--size-caption) text-subtle flex-1">
          {store.agents().length > 0
            ? `${store.agents().length} 个已配置 Agent · ${store.agents().filter((agent) => agent.permissionMode === "full_access").length} 个完全访问`
            : "尚未配置 Agent"}
        </Text>
      </View>
    </Dialog>
  );
}
