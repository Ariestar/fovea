import { LayoutAnimation, effect, keymap, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Collapsible } from "nsh/base";
import { AttentionQueue } from "./Attention";
import { BranchSearch } from "./BranchSearch";
import { Dot, Glyph, Hairline, Press } from "./atoms";
import { animateLayout, branchTransition, enterMotion, motionSpring, motionTokens, transitionStyle } from "./motion";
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
  activeInstructionId: string | null;
  onOpenInstruction: (instructionId: string) => void;
  onFocusComposer: () => void;
  onOpenSettings: () => void;
  onOpenAgents: () => void;
  onOpenShortcuts: () => void;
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
  const appliedQuery = signal("");
  let composing = false;
  const parkedOpen = signal(true);
  const normalize = (value: string) => value.trim().toLowerCase();
  const searching = () => appliedQuery().trim().length > 0;

  effect(() => {
    store.homeId();
    query.set("");
    appliedQuery.set("");
    composing = false;
    store.clearMessageSearch();
  });

  effect(() => {
    const q = appliedQuery().trim();
    if (q.length >= 2) void store.searchMessages(q);
    else store.clearMessageSearch();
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
    const needle = normalize(appliedQuery());
    return store
      .conversations()
      .filter((conversation) => !needle || conversation.title.toLowerCase().includes(needle));
  };

  /** Native next-commit layout retargeting; only user-driven search commits call this. */
  const animateSearchResults = () => {
    if (reduceMotion()) return;
    const phase = {
      type: "bezier" as const,
      bezier: motionTokens.easing.standard,
      duration: motionTokens.duration.fast,
    };
    LayoutAnimation.configureNext({
      duration: motionTokens.duration.fast,
      create: { ...phase, property: "opacity" as const },
      update: phase,
      delete: { ...phase, property: "opacity" as const },
    });
  };

  const applyQuery = (value: string) => {
    if (normalize(value) === normalize(appliedQuery())) return;
    animateSearchResults();
    appliedQuery.set(value);
  };

  const changeQuery = (value: string) => {
    if (!value) composing = false;
    query.set(value);
    if (!composing) applyQuery(value);
  };

  const changeComposing = (active: boolean) => {
    const wasComposing = composing;
    composing = active;
    if (wasComposing && !active) applyQuery(query());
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

  const jump = (conversationId: string, messageId?: string) => {
    composing = false;
    if (query() || appliedQuery()) {
      query.set("");
      appliedQuery.set("");
    }
    if (messageId) void store.focusMessageInConversation(conversationId, messageId);
    else void store.selectConversation(conversationId);
    props.onNavigate?.();
  };

  return (
    <View class="flex-1 min-h-0 flex-col px-[14px] pt-[14px] pb-[14px] gap-[12px]">
      <Press
        onPress={props.onOpenPalette}
        testID="sidebar-search"
        label="Search commands"
        class="h-[34px] px-[10px] gap-[8px] justify-start rounded-(--radius-inner) text-muted-foreground hover:bg-hover/60"
      >
        <Glyph mark="⌕" /><Text class="flex-1 text-(--size-label)">Search</Text>
        <Text class="text-(--size-caption) font-mono text-subtle">{keymap.label("mod+k")}</Text>
      </Press>

      <View class="gap-[1px]">
        <If when={store.connection() === "online"}>
          <Press onPress={props.onOpenBranch} testID="new-branch-top" label="New blank branch" class="h-[36px] px-[10px] gap-[9px] justify-start rounded-(--radius-inner) border border-rule-soft bg-surface">
            <Glyph mark="＋" class="text-ink" /><Text class="text-(--size-label) font-medium text-ink flex-1">New branch</Text>
          </Press>
        </If>
        <Press onPress={props.onOpenThink} testID="open-think" label="Contemplate" class="h-[32px] px-[10px] gap-[9px] justify-start rounded-(--radius-inner)">
          <Glyph mark="✳" /><Text class="text-(--size-label) text-muted-foreground flex-1">Contemplate</Text>
          <Text class="text-(--size-caption) font-mono text-subtle">T</Text>
        </Press>
        <Press onPress={props.onOpenStash} testID="top-stash" label="Park a thought" class="h-[32px] px-[10px] gap-[9px] justify-start rounded-(--radius-inner)">
          <Glyph mark="◫" /><Text class="text-(--size-label) text-muted-foreground flex-1">Park a thought</Text>
          <Text class="text-(--size-caption) font-mono text-subtle">
            {store.stash().length > 0 ? `${store.stash().length} · P` : "P"}
          </Text>
        </Press>
        <Press onPress={props.onOpenDirective} testID="new-directive" label="New directive" class="h-[32px] px-[10px] gap-[9px] justify-start rounded-(--radius-inner)">
          <Glyph mark="◇" /><Text class="text-(--size-label) text-muted-foreground flex-1">Directive</Text>
        </Press>
      </View>

      <Hairline class="opacity-60" />

      <AttentionQueue
        store={store}
        activeInstructionId={props.activeInstructionId}
        onOpenInstruction={props.onOpenInstruction}
        onFocusPermission={() => { props.onNavigate?.(); props.onFocusComposer(); }}
      />

      <If when={store.conversations().length > 1}>
        <BranchSearch
          query={query}
          onChange={changeQuery}
          onCompositionChange={changeComposing}
        />
      </If>

      <Scroll class="flex-1 min-h-0">
        <If when={searching() && (store.messageSearch().length > 0 || store.messageSearching())}>
          <View testID="search-content-matches" class="flex-col gap-[1px] pb-[8px]">
            <Text class="px-[8px] pt-[2px] pb-[3px] text-(--size-caption) font-medium text-subtle">
              {store.messageSearching()
                ? t("sidebar.searchMatches")
                : t("sidebar.searchCount", { count: store.messageSearch().length })}
            </Text>
            <Each of={store.messageSearch()} key={(hit) => hit.messageId}>
              {(hit) => (
                <Press
                  testID={`search-hit-${hit().messageId}`}
                  label={`打开匹配消息 ${hit().title}`}
                  onPress={() => jump(hit().conversationId, hit().messageId)}
                  class="flex-col items-start gap-[2px] px-[10px] py-[6px] rounded-(--radius-control) hover:bg-hover/60"
                  style={transitionStyle("background-color", "fast")}
                >
                  <View class="flex-row items-center gap-[6px] w-full">
                    <Glyph mark="◇" />
                    <Text
                      class="flex-1 min-w-0 text-(--size-label) text-ink"
                      style={{ numberOfLines: 1 }}
                    >
                      {hit().title}
                    </Text>
                    <Text class="text-(--size-caption) font-mono text-subtle">
                      {hit().role === "user" ? t("common.you") : t("common.agent")}
                    </Text>
                  </View>
                  <Text
                    class="pl-[20px] text-(--size-caption) text-muted-foreground leading-[1.5]"
                    style={{ numberOfLines: 2 }}
                  >
                    {hit().snippet}
                  </Text>
                </Press>
              )}
            </Each>
          </View>
        </If>
        <If
          when={visible().length > 0}
          else={
            <If
              when={
                searching() &&
                store.messageSearch().length === 0 &&
                !store.messageSearching()
              }
            >
              <Text class="px-[8px] py-[6px] text-(--size-caption) text-subtle">{t("sidebar.noMatches")}</Text>
            </If>
          }
        >
          <View class="flex-col gap-[10px] pb-[2px]">
            <Each of={layers()} key={(layer) => layer.id}>
              {(layer) => (
                <View testID={`layer-${layer().id}`} class="flex-col gap-[1px]">
                  <View class="flex-row items-center justify-between px-[8px] pt-[4px] pb-[3px]">
                    <Text class="text-(--size-caption) font-medium text-subtle">
                      {layer().label}
                    </Text>
                    <Text class="text-(--size-caption) text-subtle opacity-70">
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
                          animateLayout("fast");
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

      <View class="border-t border-rule-soft pt-[8px] flex-col gap-[1px]">
        <Press
          testID="open-agents"
          onPress={props.onOpenAgents}
          label={t("sidebar.openAgents")}
          class="h-[32px] px-[10px] gap-[8px] justify-start rounded-(--radius-inner)"
        >
          <Glyph mark="◇" />
          <Text class="text-(--size-label) text-muted-foreground flex-1">Agents</Text>
          <Text class="text-(--size-caption) font-mono text-subtle">
            {store.agents().length}
          </Text>
        </Press>
        <Press
          testID="open-shortcuts"
          onPress={props.onOpenShortcuts}
          label={t("sidebar.shortcuts")}
          class="h-[32px] px-[10px] gap-[8px] justify-start rounded-(--radius-inner)"
        >
          <Glyph mark="⌨" />
          <Text class="text-(--size-label) text-muted-foreground flex-1">Shortcuts</Text>
          <Text class="text-(--size-caption) font-mono text-subtle">?</Text>
        </Press>
        <View
          sharedBounds={reduceMotion() ? undefined : "settings-page"}
          sharedResize="clip"
          sharedTransition={branchTransition.enter}
          class="flex-col"
        >
          <Press
            testID="open-settings"
            onPress={props.onOpenSettings}
            label={t("sidebar.settings")}
            class="h-[34px] px-[10px] gap-[8px] justify-start rounded-(--radius-inner)"
          >
            <Glyph mark="⚙" />
            <Text class="text-(--size-label) text-muted-foreground flex-1">Settings</Text>
          </Press>
        </View>
      </View>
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
        class={`h-[28px] shrink-0 ${snoozed() ? "px-[7px] mr-[2px] rounded-(--radius-control) bg-surface" : `w-[28px] mr-[2px] ${active() ? "opacity-70 hover:opacity-100" : "opacity-0 hover:opacity-100"}`}`}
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
        label={t("a11y.putBack")}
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
        label={t("common.delete")}
        class="w-[20px] h-[20px] shrink-0 mt-[3px]"
      >
        <Glyph mark="×" class="w-[10px] h-[10px]" />
      </Press>
    </View>
  );
}
