import { effect, keymap, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { AttentionQueue } from "./Attention";
import { BranchSearch } from "./BranchSearch";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger, Input } from "nsh-ui";

import { IconButton, Dot, Glyph, Hairline, Press } from "./atoms";
import { MorphSource, openMorphPage } from "./Morph";
import { animateLayout, animateList, sharedBoundsProps, dimStyle, enterMotion, transitionStyle } from "./motion";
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
  const animateSearchResults = () => animateList("fast", "drop", "fade");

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
      { id: "working", label: t("sidebar.working"), conversations: groups.working },
      { id: "snoozed", label: t("sidebar.snoozed"), conversations: groups.snoozed },
      { id: "quiet", label: t("sidebar.quiet"), conversations: groups.quiet },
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
    <View class="flex-1 min-h-0 flex-col px-[10px] py-[10px] gap-[10px]">
      <Press row
        onPress={props.onOpenPalette}
        testID="sidebar-search"
        label={t("sidebar.commands")}
        class="h-[32px] px-[10px] gap-[8px] justify-start bg-card border border-rule-soft text-muted-foreground"
        style={dimStyle(store.spotlight(), "panel")}
      >
        <Glyph mark="⌕" /><Text class="flex-1 text-(--size-label) text-muted-foreground">{t("sidebar.commands")}</Text>
        <Text class="text-(--size-caption) font-mono text-subtle">{keymap.label("mod+k")}</Text>
      </Press>

      <View class="gap-[1px]" style={dimStyle(store.spotlight(), "panel")}>
        <If when={store.connection() === "online"}>
          <MorphSource id="sidebar:branch" class="flex-col">
            <Press row
              onPress={() => openMorphPage("sidebar:branch", props.onOpenBranch)}
              testID="new-branch-top"
              label={t("a11y.newBranch")}
              class="h-[34px] px-[10px] gap-[9px] justify-start"
            >
              <Glyph mark="＋" class="text-ink" /><Text class="text-(--size-label) font-medium text-ink flex-1">{t("a11y.newBranch")}</Text>
            </Press>
          </MorphSource>
        </If>
        <MorphSource id="sidebar:think" class="flex-col">
          <Press row
            onPress={() => openMorphPage("sidebar:think", props.onOpenThink)}
            testID="open-think"
            label={t("dialog.think.title")}
            class="h-[32px] px-[10px] gap-[9px] justify-start"
          >
            <Glyph mark="✳" /><Text class="text-(--size-label) text-muted-foreground flex-1">{t("dialog.think.title")}</Text>
            <Text class="text-(--size-caption) font-mono text-subtle">T</Text>
          </Press>
        </MorphSource>
        <MorphSource id="sidebar:stash" class="flex-col">
          <Press row
            onPress={() => openMorphPage("sidebar:stash", props.onOpenStash)}
            testID="top-stash"
            label={t("dialog.stash.title")}
            class="h-[32px] px-[10px] gap-[9px] justify-start"
          >
            <Glyph mark="bookmark" /><Text class="text-(--size-label) text-muted-foreground flex-1">{t("dialog.stash.title")}</Text>
            <Text class="text-(--size-caption) font-mono text-subtle">
              {store.stash().length > 0 ? `${store.stash().length} · P` : "P"}
            </Text>
          </Press>
        </MorphSource>
        <MorphSource id="sidebar:directive" class="flex-col">
          <Press row
            onPress={() => openMorphPage("sidebar:directive", props.onOpenDirective)}
            testID="new-directive"
            label={t("dialog.directive.title")}
            class="h-[32px] px-[10px] gap-[9px] justify-start"
          >
            <Glyph mark="◇" /><Text class="text-(--size-label) text-muted-foreground flex-1">{t("dialog.directive.title")}</Text>
          </Press>
        </MorphSource>
      </View>

      <Hairline class="opacity-60" />

      <Scroll class="flex-1 min-h-0" contentClass="gap-[10px] pb-[4px]">
        <AttentionQueue
          store={store}
          activeInstructionId={props.activeInstructionId}
          onOpenInstruction={props.onOpenInstruction}
          onFocusPermission={() => { props.onNavigate?.(); props.onFocusComposer(); }}
        />

        <View class="flex-col gap-[10px]" style={dimStyle(store.spotlight(), "panel")}>
        <If when={store.conversations().length > 1}>
          <BranchSearch
            query={query}
            onChange={changeQuery}
            onCompositionChange={changeComposing}
          />
        </If>
        <If when={searching() && (store.messageSearch().length > 0 || store.messageSearching())}>
          <View testID="search-content-matches" class="flex-col gap-[1px] pb-[8px]">
            <Text class="px-[8px] pt-[2px] pb-[3px] text-(--size-caption) font-medium text-subtle">
              {store.messageSearching()
                ? t("sidebar.searchMatches")
                : t("sidebar.searchCount", { count: store.messageSearch().length })}
            </Text>
            <Each of={store.messageSearch()} key={(hit) => hit.messageId}>
              {(hit) => (
                <Press row
                  testID={`search-hit-${hit().messageId}`}
                  label={t("sidebar.match", { title: hit().title })}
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
            <Each of={layers().filter((layer) => layer.conversations.length > 0)} key={(layer) => layer.id}>
              {(layer) => (
                <View testID={`layer-${layer().id}`} class="flex-col gap-[1px]">
                  <View class="flex-row items-center justify-between px-[8px] pt-[4px] pb-[3px]">
                    <Text class="text-(--size-caption) font-medium text-subtle">
                      {layer().label}
                    </Text>
                    <Text class="text-(--size-caption) text-subtle">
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
        </View>
      </Scroll>

      <If when={store.stash().length > 0}>
        <View testID="parked-section" class="border-t border-rule-soft pt-[5px]" style={{ ...dimStyle(store.spotlight(), "secondary"), ...transitionStyle("border-color, opacity", "normal") }}>
          <Accordion
            value={parkedOpen() ? ["parked"] : []}
            onChange={({ value }) => {
              animateLayout("fast");
              parkedOpen.set(value.includes("parked"));
            }}
          >
            <AccordionItem value="parked" class="border-b-0">
              <AccordionTrigger
                testID="parked-toggle"
                accessibilityLabel={t("worktree.parked")}
                class="h-[31px] px-[6px] gap-[7px] justify-start"
                iconClass="hidden"
              >
                <View class="flex-1 min-w-0 flex-row items-center gap-[7px]">
                  <Glyph mark="bookmark" />
                  <Text class="text-(--size-caption) text-muted-foreground flex-1">{t("worktree.parked")}</Text>
                  <Text class="text-(--size-caption) font-mono text-subtle">{store.stash().length}</Text>
                  <Glyph mark="›" style={{ transform: parkedOpen() ? "rotate(90deg)" : "rotate(0deg)" }} />
                </View>
              </AccordionTrigger>
              <AccordionPanel class="p-0">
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
              </AccordionPanel>
            </AccordionItem>
          </Accordion>
        </View>
      </If>

      <View class="border-t border-rule-soft pt-[8px] flex-row items-center gap-[2px]" style={dimStyle(store.spotlight(), "panel")}>
        <View
          {...sharedBoundsProps("settings-page")}
          class="flex-1 min-w-0"
        >
          <Press testID="open-settings" onPress={props.onOpenSettings} label={t("sidebar.settings")}
            class="h-[34px] px-[10px] gap-[8px] justify-start">
            <Glyph mark="⚙" />
            <Text class="text-(--size-label) text-muted-foreground">{t("sidebar.settings")}</Text>
          </Press>
        </View>
        <IconButton testID="open-agents" mark="agent" label={t("sidebar.openAgents")} onPress={props.onOpenAgents} />
        <MorphSource id="sidebar:shortcuts" class="flex-row items-center">
          <IconButton
            testID="open-shortcuts"
            mark="⌨"
            label={t("sidebar.shortcuts")}
            onPress={() => openMorphPage("sidebar:shortcuts", props.onOpenShortcuts)}
          />
        </MorphSource>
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
  const editing = signal(false);
  const draft = signal("");
  const beginEdit = () => {
    draft.set(conversation().title);
    editing.set(true);
  };
  const commit = async () => {
    if (!editing()) return;
    const next = draft().trim();
    if (!next || next === conversation().title) {
      editing.set(false);
      if (!next) draft.set(conversation().title);
      return;
    }
    editing.set(false);
    const ok = await props.store.renameConversation(conversation().id, next);
    if (!ok) draft.set(conversation().title);
  };
  const cancel = () => {
    editing.set(false);
    draft.set(conversation().title);
  };

  return (
    <View
      testID={`branch-row-${conversation().id}`}
      class={`flex-row items-center min-h-[34px] rounded-(--radius-control) ${
        active() ? "bg-sidebar-accent" : "hover:bg-hover/40"
      }`}
      style={transitionStyle("background-color", "fast")}
    >
      <If
        when={editing()}
        else={
          <Press
            onPress={(event) => {
              if (event?.clickCount === 2) beginEdit();
              else props.onOpen();
            }}
            label={`${t("command.branch")} · ${conversation().title}`}
            row testID={`branch-open-${conversation().id}`}
            selected={active()}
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
        }
      >
        <Input
          testID={`branch-rename-input-${conversation().id}`}
          accessibilityLabel={t("a11y.renameBranch")}
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => {
            draft.set(event.value);
            void commit();
          }}
          onBlur={() => void commit()}
          onKeyPress={(event) => {
            if (event.key === "Escape") cancel();
          }}
          autoFocus
          selectTextOnFocus
          autoCapitalize="none"
          autoCorrect={false}
          variant="unstyled"
          size="sm"
          class="flex-1 min-w-0 h-[34px] px-[8px] text-(--size-label) text-ink"
        />
      </If>
      <Press
        testID={`branch-snooze-${conversation().id}`}
        label={`${snoozed() ? t("sidebar.wake") : t("sidebar.snoozed")} · ${conversation().title}`}
        onPress={() => props.store.setSnoozed(conversation().id, !snoozed())}
        class={`h-[28px] shrink-0 ${snoozed() ? "px-[7px] mr-[2px] rounded-(--radius-control) bg-surface" : `w-[28px] mr-[2px] ${active() ? "opacity-70 hover:opacity-100" : "opacity-0 hover:opacity-100"}`}`}
      >
        <If
          when={snoozed()}
          else={<Glyph mark="◷" class={unfocused() ? "opacity-50" : ""} />}
        >
          <Text class="text-(--size-caption) text-muted-foreground">{t("sidebar.wake")}</Text>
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
