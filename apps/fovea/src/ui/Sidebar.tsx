import { effect, Image, keymap, Scroll, signal, Text, View } from "nsh";
import { Collapsible, Popover } from "nsh/base";
import { Appearance } from "./Appearance";
import { AttentionQueue } from "./Attention";
import { BranchSearch } from "./BranchSearch";
import foveaIcon from "./icons/fovea.svg";
import { Dot, Glyph, Press } from "./atoms";
import { animateLayout, enterMotion, motionSpring, transitionStyle } from "./motion";
import { restoreParkedThought } from "./stash";
import type { Conversation, StashItem } from "../model";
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
  onOpenWorkbench: () => void;
  onNavigate?: () => void;
}

type LayerId = "working" | "snoozed" | "quiet";
interface Layer {
  id: LayerId;
  label: string;
  conversations: Conversation[];
}

export function Sidebar(props: SidebarProps) {
  const store = props.store;
  const query = signal("");
  const parkedOpen = signal(true);
  const settingsOpen = signal(false);
  const searching = () => query().trim().length > 0;

  effect(() => {
    store.homeId();
    query.set("");
  });

  const hasUnread = (conversation: Conversation) =>
    store.unseenCount(conversation) > 0 ||
    store
      .notesFor(conversation.id)
      .some((note) => note.kind === "error" || note.kind === "disconnected");

  const isWorking = (conversation: Conversation): boolean =>
    store.conversationId() === conversation.id ||
    Boolean(store.runFor(conversation.id)) ||
    hasUnread(conversation);

  const visible = (): Conversation[] => {
    const needle = query().trim().toLowerCase();
    return store
      .conversations()
      .filter((conversation) => !needle || conversation.title.toLowerCase().includes(needle));
  };

  const layers = (): Layer[] => {
    const groups: Record<LayerId, Conversation[]> = {
      working: [],
      snoozed: [],
      quiet: [],
    };
    for (const conversation of visible()) {
      if (store.isSnoozed(conversation.id)) groups.snoozed.push(conversation);
      else if (isWorking(conversation)) groups.working.push(conversation);
      else groups.quiet.push(conversation);
    }
    return [
      { id: "working", label: "Working", conversations: groups.working },
      { id: "snoozed", label: "Snoozed", conversations: groups.snoozed },
      { id: "quiet", label: "Quiet", conversations: groups.quiet },
    ];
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

      <If when={store.conversations().length > 1}>
        <BranchSearch query={query} onChange={(value) => query.set(value)} />
      </If>

      <Scroll class="flex-1 min-h-0">
        <If
          when={visible().length > 0}
          else={
            <If when={searching()}>
              <Text class="px-[8px] py-[6px] text-(--size-caption) text-subtle">没有匹配的分支</Text>
            </If>
          }
        >
          <View class="flex-col gap-[10px] pb-[2px]">
            <Each of={layers()} key={(layer) => layer.id}>
              {(layer) => (
                <View testID={`layer-${layer().id}`} class="flex-col gap-[1px]">
                  <View class="flex-row items-center justify-between px-[7px] pt-[2px] pb-[3px]">
                    <Text class="text-(--size-caption) font-semibold tracking-[0.08em] text-subtle">
                      {layer().label}
                    </Text>
                    <Text class="text-(--size-caption) font-mono text-subtle">
                      {String(layer().conversations.length)}
                    </Text>
                  </View>
                  <Each of={layer().conversations} key={(conversation) => conversation.id}>
                    {(conversation) => (
                      <BranchRow
                        store={store}
                        conversation={conversation}
                        onOpen={() => jump(conversation().id)}
                      />
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </If>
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
        <View class="flex-col gap-[10px]">
          <Appearance store={store} onClose={() => settingsOpen.set(false)} />
          <Press
            testID="open-workbench"
            onPress={() => {
              settingsOpen.set(false);
              props.onOpenWorkbench();
            }}
            label="工作区与 Agent 设置"
            class="h-[32px] px-[8px] justify-start gap-[7px] border border-rule-soft rounded-(--radius-control) bg-surface"
          >
            <Glyph mark="⚙" />
            <Text class="flex-1 text-(--size-label) text-ink">工作区与 Agent</Text>
          </Press>
        </View>
      </Popover>
    </View>
  );
}

function BranchRow(props: {
  store: FoveaStore;
  conversation: () => Conversation;
  onOpen: () => void;
}) {
  const conversation = props.conversation;
  const active = () => props.store.conversationId() === conversation().id;
  const snoozed = () => props.store.isSnoozed(conversation().id);
  const unfocused = () => !active() && !snoozed();
  const unseen = () => props.store.unseenCount(conversation());
  const hasRun = () => Boolean(props.store.runFor(conversation().id));
  const hasError = () =>
    props.store
      .notesFor(conversation().id)
      .some((note) => note.kind === "error" || note.kind === "disconnected");
  const tone = () => (hasError() ? "error" : hasRun() ? "run" : active() ? "ok" : "idle");

  return (
    <View
      testID={`branch-row-${conversation().id}`}
      class={`flex-row items-center min-h-[34px] rounded-(--radius-control) ${
        active() ? "bg-sidebar-accent" : ""
      }`}
      style={transitionStyle("background-color", "fast")}
    >
      <Press
        onPress={props.onOpen}
        label={`打开分支：${conversation().title}`}
        testID={`branch-open-${conversation().id}`}
        class="flex-1 min-w-0 h-[34px] px-[8px] justify-start gap-[7px]"
      >
        <Dot tone={tone()} class={unfocused() ? "opacity-60" : ""} />
        <Text
          class={`flex-1 min-w-0 text-(--size-label) ${
            active()
              ? "font-medium text-ink"
              : snoozed()
                ? "text-subtle"
                : "text-muted-foreground"
          }`}
          style={{ numberOfLines: 1 }}
        >
          {conversation().title}
        </Text>
        <If when={unseen() > 0 && !active()}>
          <Text class="text-(--size-caption) font-mono text-subtle">{String(unseen())}</Text>
        </If>
      </Press>
      <Press
        testID={`branch-snooze-${conversation().id}`}
        label={snoozed() ? `Wake ${conversation().title}` : `Snooze ${conversation().title}`}
        onPress={() => props.store.setSnoozed(conversation().id, !snoozed())}
        class={`h-[28px] shrink-0 ${snoozed() ? "px-[7px] mr-[2px] rounded-(--radius-control) bg-surface" : "w-[28px] mr-[2px]"}`}
      >
        <If
          when={snoozed()}
          else={<Glyph mark="◷" class={unfocused() ? "opacity-50" : ""} />}
        >
          <Text class="text-(--size-caption) text-muted-foreground">Wake</Text>
        </If>
      </Press>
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
