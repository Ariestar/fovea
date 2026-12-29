import { effect, Image, Scroll, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { Appearance } from "./Appearance";
import { BranchSearch, branchPath, visibleBranches } from "./BranchSearch";
import foveaIcon from "./icons/fovea.svg";
import { Dot, Glyph, Press } from "./atoms";
import type { FoveaStore } from "../store";

export interface SidebarProps {
  store: FoveaStore;
  onOpenBranch: () => void;
  onOpenThink: () => void;
  onOpenStash: () => void;
  onNavigate?: () => void;
}

export function Sidebar(props: SidebarProps) {
  const store = props.store;
  const query = signal("");
  const collapsed = signal<string[]>([]);
  const searching = () => query().trim().length > 0;

  // A home brings its own branches: neither a search nor a folded subtree carries over.
  effect(() => {
    store.homeId();
    query.set("");
    collapsed.set([]);
  });

  // The active branch and its ancestors stay unfolded whenever the path changes.
  effect(() => {
    const active = store.conversationId();
    const path = branchPath(store.conversations(), active);
    path.delete(active ?? "");
    if (path.size === 0) return;
    untracked(() => {
      collapsed.update((ids) => {
        const next = ids.filter((id) => !path.has(id));
        return next.length === ids.length ? ids : next;
      });
    });
  });

  const path = () => branchPath(store.conversations(), store.conversationId());

  const rows = () =>
    visibleBranches(store.tree(), store.conversations(), collapsed(), query());

  const toggle = (id: string) => {
    collapsed.update((ids) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]));
  };

  const jump = (conversationId: string) => {
    if (query()) query.set("");
    void store.selectConversation(conversationId);
    props.onNavigate?.();
  };

  return (
    <View class="flex-1 min-h-0 flex-col px-(--space-panel) pt-4 pb-3 gap-[10px]">
      <View class="flex-row items-center gap-(--space-row) px-[6px]">
        <Image src={foveaIcon} class="w-[26px] h-[26px] tint-current text-ink" accessible={false} />
        <Text class="text-(--size-title) font-semibold tracking-[-0.02em] text-ink">Fovea</Text>
        <View class="flex-1" />
      </View>

      <View class="gap-1 py-2">
        <If when={store.connection() === "online"}>
          <Press onPress={props.onOpenBranch} testID="new-branch-top" label="新建分支" class="h-[36px] px-2 gap-3 justify-start">
            <Glyph mark="＋" /><Text class="text-(--size-label) text-ink">新分支</Text>
          </Press>
        </If>
        <Press onPress={props.onOpenThink} testID="open-think" class="h-[36px] px-2 gap-3 justify-start">
          <Glyph mark="✳" /><Text class="text-(--size-label) text-ink">沉思</Text>
        </Press>
        <Press onPress={props.onOpenStash} testID="top-stash" class="h-[36px] px-2 gap-3 justify-start">
          <Glyph mark="◫" /><Text class="text-(--size-label) text-ink flex-1">暂存</Text>
          <If when={store.stash().length > 0}><Text class="text-(--size-caption) text-subtle">{store.stash().length}</Text></If>
        </Press>
      </View>

      <If when={store.conversations().length > 1}>
        <BranchSearch query={query} onChange={(value) => query.set(value)} />
      </If>

      <Scroll class="flex-1 min-h-0">
        <View class="flex-col gap-[1px]">
          <If when={searching() && rows().length === 0}>
            <Text class="px-[8px] py-[6px] text-(--size-caption) text-subtle">没有匹配的分支</Text>
          </If>
          <Each of={rows()} key={(row) => row.node.conversation.id}>
            {(row) => {
              const conversation = () => row().node.conversation;
              const active = () => store.conversationId() === conversation().id;
              const onPath = () => path().has(conversation().id);
              const folded = () => collapsed().includes(conversation().id);
              const unseen = () => store.unseenCount(conversation());
              const hasRun = () => Boolean(store.runFor(conversation().id));
              const hasError = () =>
                store
                  .notesFor(conversation().id)
                  .some((note) => note.kind === "error" || note.kind === "disconnected");
              const inPath = () => !searching() && onPath();
              const tint = () => (active() ? "bg-sidebar-accent" : inPath() ? "bg-hover/50" : "");
              const emphasized = () => active() || row().matched || inPath();
              return (
                <View
                  testID={`branch-row-${conversation().id}`}
                  class={`flex-row items-stretch min-h-[34px] rounded-(--radius-control) overflow-hidden ${tint()}`}
                >
                  {row().hasChildren ? (
                    searching() ? (
                      <View class="w-[22px] items-center justify-center self-stretch">
                        <Text class="text-(--size-caption) text-subtle">▾</Text>
                      </View>
                    ) : (
                      <Button
                        testID={`branch-fold-${conversation().id}`}
                        expanded={!folded()}
                        accessibilityLabel={`${folded() ? "展开" : "折叠"} ${conversation().title}`}
                        onPress={() => toggle(conversation().id)}
                        class="w-[22px] self-stretch items-center justify-center hover:bg-hover active:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Text class="text-(--size-caption) text-subtle">{folded() ? "▸" : "▾"}</Text>
                      </Button>
                    )
                  ) : (
                    <View class="w-[22px]" />
                  )}
                  <Press
                    onPress={() => jump(conversation().id)}
                    class="flex-1 min-w-0 h-[34px] px-[6px] justify-start"
                  >
                    <View
                      class="flex-row items-center flex-1"
                      style={{ paddingLeft: Math.min(row().node.depth, 6) * 13 }}
                    >
                      <Dot
                        tone={hasError() ? "error" : hasRun() ? "run" : "idle"}
                        class={active() || inPath() || row().matched ? "" : "opacity-60"}
                      />
                      <Text
                        class={`ml-[7px] flex-1 text-(--size-label) ${
                          emphasized() ? "text-ink" : row().context ? "text-subtle" : "text-muted-foreground"
                        } ${active() ? "font-medium" : ""}`}
                        style={{ numberOfLines: 1 }}
                      >
                        {conversation().title}
                      </Text>
                      {unseen() > 0 && !active() ? (
                        <Text class="text-(--size-caption) font-mono text-subtle">{unseen()}</Text>
                      ) : null}
                    </View>
                  </Press>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>

      <Appearance store={store} />
    </View>
  );
}
