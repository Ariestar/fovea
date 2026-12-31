import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { PageDialog } from "./PageDialog";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { dimStyle, transitionStyle } from "./motion";
import { dimLevels } from "../theme";
import type { Conversation } from "../model";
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
  const focal = (conversation: Conversation) =>
    activeId() === conversation.id ||
    store.unseenCount(conversation) > 0 ||
    store
      .notesFor(conversation.id)
      .some((note) => note.kind === "error" || note.kind === "disconnected");

  const stats = () => [
    { id: "branches", label: t("worktree.branches"), value: rows().length, tone: "text-ink" },
    { id: "running", label: t("worktree.running"), value: running(), tone: running() > 0 ? "text-verified" : "text-ink" },
    { id: "needs", label: t("worktree.needs"), value: needs(), tone: needs() > 0 ? "text-warn" : "text-ink" },
    { id: "parked", label: t("worktree.parked"), value: parked(), tone: "text-ink" },
  ];

  return (
    <PageDialog
      testID="worktree-overlay"
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      title={t("worktree.title")}
      leading={<Glyph mark="⑃" class="text-ink" />}
      backTestID="worktree-close"
      trailing={
        <Text class="max-w-[40%] min-w-0 text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
          {store.home()?.name ?? ""}
        </Text>
      }
      class="max-w-[800px]"
    >
      <View class="flex-row flex-wrap items-center gap-[16px] pb-[16px] border-b border-rule-soft" style={dimStyle(store.spotlight(), "panel")}>
        <Each of={stats()} key={(item) => item.id}>
          {(item) => (
            <View
              testID={`worktree-stat-${item().id}`}
              class="flex-row items-center gap-[6px] rounded-(--radius-control) border border-rule-soft bg-surface px-[10px] py-[6px]"
            >
              <Text class="text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                {item().label}
              </Text>
              <Text class={`text-(--size-label) font-semibold ${item().tone}`}>
                {String(item().value)}
              </Text>
            </View>
          )}
        </Each>
      </View>

      <View class="flex-col rounded-(--radius-panel) border border-rule-soft bg-card p-[8px] shadow-sm">
        <If
          when={rows().length > 0}
          else={
            <Text class="py-[28px] text-center text-(--size-label) text-muted-foreground">
              {store.connection() === "online" ? t("worktree.emptyOnline") : t("worktree.emptyOffline")}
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
                    row testID={`worktree-row-${conversation().id}`}
                    label={`${t("command.branch")} · ${conversation().title}`}
                    selected={active()}
                    onPress={() => {
                      props.onSelect(conversation().id);
                      props.onClose();
                    }}
                    class={`w-full min-h-[48px] px-[10px] py-[8px] justify-start gap-[9px] rounded-(--radius-control) border ${
                      active() ? "border-rule bg-surface" : "border-transparent hover:bg-hover/40"
                    }`}
                    style={{
                      ...transitionStyle("background-color, border-color, opacity", "fast"),
                      opacity:
                        store.spotlight() && !focal(conversation()) ? dimLevels.ghost : 1,
                    }}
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
                          {node().parentTitle ? t("worktree.from", { title: node().parentTitle ?? "" }) : t("worktree.root")}
                          {conversation().contextMessageIds.length > 0
                            ? ` · ${t("worktree.context", { count: conversation().contextMessageIds.length })}`
                            : ""}
                        </Text>
                      </View>
                    </View>
                    <View class="flex-row items-center gap-[6px] shrink-0">
                      <If when={run()}>
                        <Badge text={run()?.agentName ?? t("status.runningLower")} tone="ok" />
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
      </View>
    </PageDialog>
  );
}
