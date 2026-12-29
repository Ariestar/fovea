import { effect, Image, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Collapsible, Popover } from "nsh/base";
import { Appearance } from "./Appearance";
import { AttentionQueue } from "./Attention";
import { BranchSearch, branchPath, visibleBranches } from "./BranchSearch";
import foveaIcon from "./icons/fovea.svg";
import { Dot, Glyph, Press } from "./atoms";
import { animateLayout, enterMotion, motionSpring, transitionStyle } from "./motion";
import { restoreParkedThought } from "./stash";
import type { StashItem } from "../model";
import type { FoveaStore } from "../store";

export interface SidebarProps {
  store: FoveaStore;
  onOpenBranch: () => void;
  onOpenThink: () => void;
  onOpenStash: () => void;
  onOpenDirective: () => void;
  onOpenPalette: () => void;
  onOpenShortcuts: () => void;
  onOpenInstruction: (instructionId: string) => void;
  onNavigate?: () => void;
}

export function Sidebar(props: SidebarProps) {
  const store = props.store;
  const query = signal("");
  const collapsed = signal<string[]>([]);
  const parkedOpen = signal(true);
  const settingsOpen = signal(false);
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
    animateLayout("fast");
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

      <Press
        onPress={props.onOpenPalette}
        testID="sidebar-search"
        label="Search commands"
        class="h-[34px] px-[9px] gap-[8px] justify-start rounded-(--radius-control) border border-rule-soft bg-card"
      >
        <Glyph mark="⌕" /><Text class="flex-1 text-(--size-label) text-muted-foreground">Search</Text>
        <View class="h-[20px] px-[5px] rounded-[5px] border border-rule-soft bg-surface items-center justify-center">
          <Text class="text-(--size-caption) font-mono text-subtle">{keymap.label("mod+k")}</Text>
        </View>
      </Press>

      <View class="gap-[2px]">
        <If when={store.connection() === "online"}>
          <Press onPress={props.onOpenBranch} testID="new-branch-top" label="New blank branch" class="h-[36px] px-[10px] gap-[9px] justify-start bg-ink">
            <Glyph mark="＋" class="text-background" /><Text class="text-(--size-label) font-medium text-background flex-1">New branch</Text>
          </Press>
        </If>
        <Press onPress={props.onOpenThink} testID="open-think" label="Contemplate" class="h-[34px] px-[9px] gap-[9px] justify-start">
          <Glyph mark="✳" /><Text class="text-(--size-label) text-ink flex-1">Contemplate</Text>
        </Press>
        <Press onPress={props.onOpenStash} testID="top-stash" label="Park a thought" class="h-[34px] px-[9px] gap-[9px] justify-start">
          <Glyph mark="◫" /><Text class="text-(--size-label) text-ink flex-1">Park a thought</Text>
          <If when={store.stash().length > 0}><Text class="text-(--size-caption) font-mono text-subtle">{store.stash().length}</Text></If>
        </Press>
        <Press onPress={props.onOpenDirective} testID="new-directive" label="New directive" class="h-[34px] px-[9px] gap-[9px] justify-start">
          <Glyph mark="◇" /><Text class="text-(--size-label) text-ink flex-1">Directive</Text>
        </Press>
      </View>

      <AttentionQueue store={store} onOpenInstruction={props.onOpenInstruction} />

      <View class="flex-row items-center justify-between px-[6px] pt-[2px]">
        <Text class="text-(--size-caption) font-semibold tracking-[0.08em] text-subtle">WORK</Text>
        <Text class="text-(--size-caption) font-mono text-subtle">{String(store.conversations().length)}</Text>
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
                  style={transitionStyle("background-color", "fast")}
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
                        style={transitionStyle("background-color, opacity", "fast")}
                        class="w-[22px] self-stretch items-center justify-center hover:bg-hover active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Glyph
                          mark="›"
                          style={{ transform: folded() ? "rotate(0deg)" : "rotate(90deg)" }}
                        />
                      </Button>
                    )
                  ) : (
                    <View class="w-[22px]" />
                  )}
                  <Press
                    onPress={() => jump(conversation().id)}
                    label={`打开分支：${conversation().title}`}
                    testID={`branch-open-${conversation().id}`}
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

      <If when={store.stash().length > 0}>
        <View testID="parked-section" class="border-t border-rule-soft pt-[5px]" style={transitionStyle("border-color", "normal")}>
          <Collapsible
            open={parkedOpen()}
            reveal
            revealSpring={motionSpring("reveal")}
            content={
              <Scroll class="max-h-[168px]" contentClass="px-[2px] pb-[3px]">
                <View testID="parked-list" class="flex-col gap-[1px]">
                  <Each of={store.stash()} key={(item) => item.id}>
                    {(item) => (
                      <ParkedRow
                        item={item}
                        onUse={() => {
                          restoreParkedThought(store, item());
                          props.onNavigate?.();
                        }}
                        onRemove={() => {
                          animateLayout("instant");
                          store.removeStash(item().id);
                        }}
                      />
                    )}
                  </Each>
                </View>
              </Scroll>
            }
          >
            <Press
              testID="parked-toggle"
              expanded={parkedOpen()}
              onPress={() => parkedOpen.set(!parkedOpen())}
              label="Parked"
              class="h-[31px] px-[6px] gap-[7px] justify-start"
            >
              <Glyph mark="◫" />
              <Text class="text-(--size-caption) text-muted-foreground flex-1">Parked</Text>
              <Text class="text-(--size-caption) font-mono text-subtle">{store.stash().length}</Text>
              <Glyph mark="›" style={{ transform: parkedOpen() ? "rotate(90deg)" : "rotate(0deg)" }} />
            </Press>
          </Collapsible>
        </View>
      </If>

      <Press
        onPress={props.onOpenShortcuts}
        testID="open-shortcuts"
        label="Keyboard shortcuts"
        class="h-[34px] px-2 gap-[7px] justify-start"
      >
        <Glyph mark="⌨" />
        <Text class="text-(--size-caption) text-muted-foreground flex-1">Shortcuts</Text>
        <Text class="text-(--size-caption) font-mono text-subtle">?</Text>
      </Press>

      <Popover
        open={settingsOpen()}
        onOpenChange={(event) => settingsOpen.set(event.open)}
        placement="top"
        align="start"
        offset={8}
        popupClass="w-[300px] rounded-(--radius-panel) border border-rule bg-popover p-[16px]"
        popupStyle={transitionStyle("opacity, transform", "fast", "enter")}
        popupStartingStyle={{ opacity: 0, transform: "translateY(6px) scale(0.97)" }}
        popupEndingStyle={{ opacity: 0, transform: "translateY(4px) scale(0.98)" }}
        trigger={
          <Press
            testID="open-settings"
            label="设置"
            class="h-[34px] px-2 gap-[7px] justify-start"
          >
            <Glyph mark="⚙" />
            <Text class="text-(--size-caption) text-muted-foreground flex-1">设置</Text>
          </Press>
        }
      >
        <Appearance store={store} onClose={() => settingsOpen.set(false)} />
      </Popover>
    </View>
  );
}

function ParkedRow(props: {
  item: () => StashItem;
  onUse: () => void;
  onRemove: () => void;
}) {
  const motion = enterMotion("fade", "instant");
  return (
    <View
      class="flex-row items-start gap-[4px] rounded-(--radius-control) hover:bg-hover"
      style={{ ...motion.style, ...transitionStyle("background-color", "fast") }}
    >
      <Press
        onPress={props.onUse}
        testID="parked-use"
        label="放回输入框"
        class="flex-1 min-w-0 px-[6px] py-[5px] justify-start"
      >
        <Text
          class="text-(--size-caption) leading-[1.4] text-muted-foreground"
          style={{ numberOfLines: 2 }}
        >
          {props.item().text}
        </Text>
      </Press>
      <Press
        onPress={props.onRemove}
        testID="parked-remove"
        label="删除"
        class="w-[20px] h-[20px] shrink-0 mt-[3px]"
      >
        <Glyph mark="×" class="w-[10px] h-[10px]" />
      </Press>
    </View>
  );
}
