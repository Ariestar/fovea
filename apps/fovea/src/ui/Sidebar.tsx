import { computed, effect, untracked, keymap, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { AttentionQueue } from "./Attention";
import { BranchSearch } from "./BranchSearch";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger, Input, Tabs, TabsList, TabsTrigger } from "nsh-ui";

import { IconButton, Glyph, Press } from "./atoms";
import { MorphSource, openMorphPage } from "./Morph";
import { animateLayout, animateList, sharedBoundsProps, dimStyle, enterMotion, transitionStyle } from "./motion";
import { restoreParkedThought } from "./stash";
import { Label } from "./system";
import { conversationKey, conversationTree } from "../model";
import type { Conversation, ConversationNode, StashItem } from "../model";
import type { FoveaStore } from "../store";

type SidebarView = "projects" | "recent" | "tree";

const viewByWorkspace = new Map<string, SidebarView>();
const scrollByWorkspace = new Map<string, number>();

function activityLabel(at: number): string | null {
  if (!Number.isFinite(at) || at <= 0) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export interface SidebarProps {
  store: FoveaStore;
  onOpenThink: () => void;
  onOpenStash: () => void;
  onOpenDirective: () => void;
  onOpenReturnNote: () => void;
  onOpenPalette: () => void;
  onOpenInstruction: (instructionId: string) => void;
  onFocusComposer: () => void;
  onOpenSettings: () => void;
  onOpenAgents: () => void;
  onOpenShortcuts: () => void;
  onNavigate?: () => void;
}

export function Sidebar(props: SidebarProps) {
  const store = props.store;
  const view = signal<SidebarView>("tree");
  const query = signal("");
  const appliedQuery = signal("");
  let composing = false;
  const parkedOpen = signal(true);
  const collapsed = signal<ReadonlySet<string>>(new Set());
  const normalize = (value: string) => value.trim().toLowerCase();
  const searching = () => appliedQuery().trim().length > 0;

  effect(() => {
    const home = store.workspaceId();
    view.set(home ? viewByWorkspace.get(home) ?? "tree" : "tree");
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

  const tree = computed(() => {
    const nodes = conversationTree(store.conversations());
    const parents = new Map<string, string>();
    const descendants = new Map<string, number>();
    const lastChild = new Map<string, string>();
    for (const { conversation: { id, parentId }, depth } of nodes) {
      if (depth && parentId) {
        parents.set(id, parentId);
        lastChild.set(parentId, id);
      }
    }
    for (let i = nodes.length - 1; i >= 0; i--) {
      const id = nodes[i].conversation.id;
      const parent = parents.get(id);
      if (parent) descendants.set(parent, (descendants.get(parent) ?? 0) + 1 + (descendants.get(id) ?? 0));
    }
    const guides: number[] = [];
    const branches = nodes.map((node) => {
      const { id, parentId } = node.conversation;
      const depth = Math.min(node.depth, 5);
      while (guides.length && guides[guides.length - 1] >= depth) guides.pop();
      const last = parentId !== null && lastChild.get(parentId) === id;
      const lines = guides.slice();
      if (depth && !last) guides.push(depth);
      return { ...node, lines, last };
    });
    return { nodes: branches, parents, descendants };
  });

  const reveal = (id: string) => {
    const { parents } = tree();
    const next = new Set(untracked(collapsed));
    let changed = false;
    for (let parent = parents.get(id); parent; parent = parents.get(parent)) {
      if (next.delete(parent)) changed = true;
    }
    if (changed) collapsed.set(next);
  };
  effect(() => {
    const id = store.conversationId();
    if (id) untracked(() => reveal(id));
  });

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

  const projectNameByConversation = computed(() => {
    const conversations = store.conversations();
    const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
    const projectNames = new Map(store.projects().map((project) => [project.id, project.name]));
    const names = new Map<string, string | null>();
    for (const conversation of conversations) {
      const seen = new Set<string>();
      let current: Conversation | undefined = conversation;
      let name: string | null = null;
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        if (current.projectId) {
          name = projectNames.get(current.projectId) ?? null;
          break;
        }
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      names.set(conversation.id, name);
    }
    return names;
  });

  const sourceNodes = computed(() => {
    const nodes = tree().nodes;
    if (!searching()) return nodes;
    const needle = normalize(appliedQuery());
    return nodes.filter(({ conversation, parentTitle }) =>
      normalize(conversation.title).includes(needle) ||
      normalize(parentTitle ?? "").includes(needle) ||
      (view() === "projects" &&
        normalize(projectNameByConversation().get(conversation.id) ?? "").includes(needle))
    );
  });

  const treeRows = computed(() => {
    if (searching()) return sourceNodes();
    const { nodes, descendants } = tree();
    const visible = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      visible.push(node);
      if (collapsed().has(node.conversation.id)) i += descendants.get(node.conversation.id) ?? 0;
    }
    return visible;
  });

  const activity = computed(() => {
    const home = store.workspaceId();
    const persisted = store.persistedRuns();
    const active = store.runs();
    const values = new Map<string, number>();
    for (const conversation of store.conversations()) {
      let latest = conversation.createdAt ? Date.parse(conversation.createdAt) : 0;
      if (!Number.isFinite(latest)) latest = 0;
      if (home) {
        for (const run of persisted[conversationKey(home, conversation.id)] ?? []) {
          const raw = run.updatedAt ?? run.createdAt;
          const stamp = raw ? Date.parse(raw) : 0;
          if (Number.isFinite(stamp) && stamp > latest) latest = stamp;
        }
      }
      for (const run of Object.values(active)) {
        if (run.conversationId === conversation.id && run.startedAt > latest) latest = run.startedAt;
      }
      values.set(conversation.id, latest);
    }
    return values;
  });

  const projectGroups = computed((): { id: string; title: string; rows: ConversationNode[] }[] => {
    const nodes = sourceNodes();
    const conversations = store.conversations();
    const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
    const projectOf = (conversation: Conversation): string | null => {
      const seen = new Set<string>();
      let current: Conversation | undefined = conversation;
      while (current && !seen.has(current.id)) {
        seen.add(current.id);
        if (current.projectId) return current.projectId;
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return null;
    };
    const groups: { id: string; title: string; rows: ConversationNode[] }[] = [];
    const assigned = new Set<string>();
    for (const project of store.projects()) {
      const rows = nodes.filter((node) => projectOf(node.conversation) === project.id);
      for (const row of rows) assigned.add(row.conversation.id);
      if (rows.length > 0 || !searching()) groups.push({ id: project.id, title: project.name, rows });
    }
    const rest = nodes.filter((node) => !assigned.has(node.conversation.id));
    if (rest.length > 0) groups.push({ id: "__unbound__", title: t("sidebar.noProject"), rows: rest });
    return groups;
  });

  const recentRows = computed(() => {
    const rows = sourceNodes().slice();
    rows.sort(
      (left, right) =>
        (activity().get(right.conversation.id) ?? 0) - (activity().get(left.conversation.id) ?? 0),
    );
    return rows;
  });

  const workCount = computed(() => {
    if (view() === "projects") {
      return projectGroups().reduce((sum, group) => sum + group.rows.length, 0);
    }
    if (view() === "recent") return recentRows().length;
    return treeRows().length;
  });

  const changeView = (next: string) => {
    if (next !== "projects" && next !== "recent" && next !== "tree") return;
    if (next === view()) return;
    animateList("fast", "drop", "fade");
    view.set(next);
    const home = store.workspaceId();
    if (home) viewByWorkspace.set(home, next);
  };

  const toggleBranch = (id: string) => {
    const next = new Set(collapsed());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    animateLayout();
    collapsed.set(next);
  };

  const jump = (conversationId: string, messageId?: string) => {
    composing = false;
    if (query() || appliedQuery()) {
      query.set("");
      appliedQuery.set("");
    }
    reveal(conversationId);
    if (messageId) void store.focusMessageInConversation(conversationId, messageId);
    else void store.selectConversation(conversationId);
    props.onNavigate?.();
  };

  const savedScroll = () => {
    const home = store.workspaceId();
    return home ? scrollByWorkspace.get(home) ?? 0 : 0;
  };
  const rememberScroll = (y: number) => {
    const home = store.workspaceId();
    if (home) scrollByWorkspace.set(home, y);
  };

  return (
    <View class="flex-1 min-h-0 flex-col px-3 py-3 gap-3">
      <View testID="sidebar-search-entry" class="flex-row items-center gap-1 rounded-(--radius-control) bg-card border border-rule-soft px-1">
        <View class="flex-1 min-w-0">
          <BranchSearch embedded query={query} onChange={changeQuery} onCompositionChange={changeComposing}
            placeholder={t("sidebar.searchPlaceholder")} />
        </View>
        <Press testID="sidebar-search" label={t("sidebar.commands")} size="xs" onPress={props.onOpenPalette}
          class="shrink-0 px-1" style={dimStyle(store.spotlight(), "panel")}>
          <Text class="text-(--size-caption) font-mono text-subtle">{keymap.label("mod+k")}</Text>
        </Press>
      </View>
      <View class="flex-row items-center gap-1" style={dimStyle(store.spotlight(), "panel")}>
        <Press row onPress={props.onOpenThink} testID="open-think" label={t("topbar.newChat")}
          class="flex-1 min-w-0 h-8 px-2 gap-2 justify-start rounded-(--radius-control)">
          <Glyph mark="＋" /><Text class="text-(--size-label) font-medium text-ink">{t("topbar.newChat")}</Text>
        </Press>
        <MorphSource id="sidebar:stash" class="flex-row">
          <IconButton mark="bookmark" testID="top-stash" label={t("dialog.stash.title")}
            onPress={() => openMorphPage("sidebar:stash", props.onOpenStash)} />
        </MorphSource>
        <MorphSource id="sidebar:directive" class="flex-row">
          <IconButton mark="◇" testID="new-directive" label={t("dialog.directive.title")}
            onPress={() => openMorphPage("sidebar:directive", props.onOpenDirective)} />
        </MorphSource>
        <IconButton
          mark="◷"
          testID="open-return-note"
          label={t("dialog.returnNote.title")}
          selected={Boolean(store.horizon())}
          disabled={store.connection() !== "online" || !store.conversation()}
          onPress={props.onOpenReturnNote}
        />
      </View>

      <Scroll
        fadingEdgeLength={12}
        class="flex-1 min-h-0"
        contentClass="flex-col gap-3 pb-1"
        contentOffset={{ y: savedScroll() }}
        onScroll={({ offset }) => rememberScroll(offset.y)}
      >
        <AttentionQueue
          store={store}
          onOpenInstruction={props.onOpenInstruction}
          onFocusPermission={() => { props.onNavigate?.(); props.onFocusComposer(); }}
          onNavigate={props.onNavigate}
        />

        <View class="flex-col gap-2" style={dimStyle(store.spotlight(), "panel")}>
          <Tabs value={view()} onChange={({ value }) => changeView(value)}>
            <TabsList variant="line" size="xs" class="w-full" accessibilityLabel={t("sidebar.views")}>
              <TabsTrigger value="projects" testID="sidebar-view-projects" class="flex-1 text-(--size-caption)">
                {t("sidebar.projects")}
              </TabsTrigger>
              <TabsTrigger value="recent" testID="sidebar-view-recent" class="flex-1 text-(--size-caption)">
                {t("sidebar.recent")}
              </TabsTrigger>
              <TabsTrigger value="tree" testID="sidebar-view-tree" class="flex-1 text-(--size-caption)">
                {t("sidebar.thoughtTree")}
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <If when={searching() && (store.messageSearch().length > 0 || store.messageSearching())}>
            <View testID="search-content-matches" class="flex-col gap-px pb-2">
              <Text class="px-2 pt-0.5 pb-1 text-(--size-caption) font-medium text-subtle">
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
                    class="flex-col items-start gap-1 px-2.5 py-2 rounded-(--radius-control) hover:bg-hover/60"
                    style={transitionStyle("background-color", "fast")}
                  >
                    <View class="flex-row items-center gap-1.5 w-full">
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
                      class="pl-5 text-(--size-caption) text-muted-foreground leading-[1.5]"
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
            when={workCount() > 0}
            else={
              <If
                when={
                  searching() &&
                  store.messageSearch().length === 0 &&
                  !store.messageSearching()
                }
              >
                <Text class="px-2 py-1.5 text-(--size-caption) text-subtle">{t("sidebar.noMatches")}</Text>
              </If>
            }
          >
            <If when={view() === "tree"}>
              <View testID="branch-tree" class="flex-col pb-1">
                <View class="flex-row items-center justify-between px-2 pt-1 pb-1">
                  <Label>{t("worktree.branches")}</Label>
                  <Text class="text-(--size-caption) tabular-nums text-subtle">{String(treeRows().length)}</Text>
                </View>
                <Each of={treeRows()} key={(node) => node.conversation.id}>
                  {(node) => (
                    <BranchRow
                      store={store}
                      conversation={() => node().conversation}
                      depth={() => searching() ? 0 : node().depth}
                      lastChild={() => node().last}
                      guides={() => searching() ? [] : node().lines}
                      searchResult={searching}
                      parentTitle={() => node().parentTitle}
                      descendants={() => searching() ? 0 : tree().descendants.get(node().conversation.id) ?? 0}
                      collapsed={() => collapsed().has(node().conversation.id)}
                      onToggle={() => toggleBranch(node().conversation.id)}
                      onOpen={() => jump(node().conversation.id)}
                    />
                  )}
                </Each>
              </View>
            </If>

            <If when={view() === "projects"}>
              <View testID="branch-projects" class="flex-col pb-1">
                <Each of={projectGroups()} key={(group) => group.id}>
                  {(group) => (
                    <View class="flex-col gap-0.5 pb-1">
                      <View
                        testID={`branch-project-${group().id}`}
                        class="flex-row items-center gap-2 px-2 pt-1.5 pb-0.5"
                      >
                        <Glyph mark="folder" class="text-subtle" />
                        <Text
                          class="flex-1 min-w-0 text-(--size-caption) font-medium text-muted-foreground"
                          style={{ numberOfLines: 1 }}
                        >
                          {group().title}
                        </Text>
                        <Text class="text-(--size-caption) tabular-nums text-subtle">{String(group().rows.length)}</Text>
                      </View>
                      <Each of={group().rows} key={(node) => node.conversation.id}>
                        {(node) => (
                          <BranchRow
                            store={store}
                            conversation={() => node().conversation}
                            depth={() => 0}
                            lastChild={() => true}
                            guides={() => []}
                            searchResult={searching}
                            parentTitle={() => node().parentTitle}
                            descendants={() => 0}
                            collapsed={() => false}
                            onToggle={() => {}}
                            onOpen={() => jump(node().conversation.id)}
                          />
                        )}
                      </Each>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <If when={view() === "recent"}>
              <View testID="branch-recent" class="flex-col pb-1">
                <View class="flex-row items-center justify-between px-2 pt-1 pb-1">
                  <Label>{t("sidebar.recent")}</Label>
                  <Text class="text-(--size-caption) tabular-nums text-subtle">{String(recentRows().length)}</Text>
                </View>
                <Each of={recentRows()} key={(node) => node.conversation.id}>
                  {(node) => (
                    <BranchRow
                      store={store}
                      conversation={() => node().conversation}
                      depth={() => 0}
                      lastChild={() => true}
                      guides={() => []}
                      searchResult={searching}
                      parentTitle={() => node().parentTitle}
                      descendants={() => 0}
                      collapsed={() => false}
                      meta={() => activityLabel(activity().get(node().conversation.id) ?? 0)}
                      onToggle={() => {}}
                      onOpen={() => jump(node().conversation.id)}
                    />
                  )}
                </Each>
              </View>
            </If>
          </If>
        </View>
      </Scroll>

      <If when={store.stash().length > 0}>
        <View testID="parked-section" class="border-t border-rule-soft pt-2" style={{ ...dimStyle(store.spotlight(), "secondary"), ...transitionStyle("border-color, opacity", "normal") }}>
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
                class="h-8 px-2 gap-2 justify-start rounded-(--radius-control)"
                iconClass="hidden"
              >
                <View class="flex-1 min-w-0 flex-row items-center gap-2">
                  <Glyph mark="bookmark" />
                  <Text class="text-(--size-caption) text-muted-foreground flex-1">{t("worktree.parked")}</Text>
                  <Text class="text-(--size-caption) tabular-nums text-subtle">{store.stash().length}</Text>
                  <Glyph mark="›" style={{ transform: parkedOpen() ? "rotate(90deg)" : "rotate(0deg)" }} />
                </View>
              </AccordionTrigger>
              <AccordionPanel class="p-0">
                <Scroll class="max-h-[168px]" contentClass="px-0.5 pb-1">
                  <View testID="parked-list" class="flex-col gap-px">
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

      <View class="border-t border-rule-soft pt-2 flex-row items-center gap-1" style={dimStyle(store.spotlight(), "panel")}>
        <View
          {...sharedBoundsProps("settings-page")}
          class="flex-1 min-w-0"
        >
          <Press testID="open-settings" onPress={props.onOpenSettings} label={t("sidebar.settings")}
            class="h-9 px-2.5 gap-2 justify-start rounded-(--radius-control)">
            <Glyph mark="⚙" class="text-subtle" />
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
  depth: () => number;
  parentTitle: () => string | null;
  descendants: () => number;
  lastChild: () => boolean;
  guides: () => number[];
  searchResult: () => boolean;
  collapsed: () => boolean;
  meta?: () => string | null;
  onToggle: () => void;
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
      class={`flex-row items-center min-h-9 rounded-(--radius-control) ${
        active() ? "bg-sidebar-accent" : "hover:bg-hover/60"
      }`}
      style={{ paddingLeft: Math.min(props.depth(), 5) * 12, ...transitionStyle("background-color", "fast") }}
    >
      <If when={props.depth() > 0}>
        <Each of={props.guides()} key={(level) => level}>
          {(level) => <View class="absolute top-0 bottom-0 border-l border-rule"
            style={{ left: level() * 12 - 1, pointerEvents: "none" }} />}
        </Each>
        <View class="absolute top-0 bottom-0 w-2" style={{ left: Math.min(props.depth(), 5) * 12 - 1, pointerEvents: "none" }}>
          <View class="flex-1 border-l border-b border-rule" />
          <View class={props.lastChild() ? "flex-1" : "flex-1 border-l border-rule"} />
        </View>
      </If>
      <If when={props.descendants() > 0} else={<View class="w-6 shrink-0" />}>

        <Press
          testID={`branch-toggle-${conversation().id}`}
          label={props.collapsed() ? t("sidebar.expandBranch") : t("sidebar.collapseBranch")}
          expanded={!props.collapsed()} disclosure
          onPress={props.onToggle}
          class="w-6 h-9 shrink-0 rounded-none"
        >
          <Glyph mark="›" style={{ transform: props.collapsed() ? "rotate(0deg)" : "rotate(90deg)" }} />
        </Press>
      </If>
      <If
        when={editing()}
        else={
          <Press
            onPress={(event) => {
              if (event?.clickCount === 2) beginEdit();
              else props.onOpen();
            }}
            label={`${props.parentTitle() ? t("worktree.from", { title: props.parentTitle() ?? "" }) + " · " : ""}${conversation().title}`}
            row testID={`branch-open-${conversation().id}`}
            selected={active()}
            class="flex-1 min-w-0 h-9 px-2 justify-start gap-2 selected:bg-transparent"
          >
            <If when={hasError() || hasRun()} else={<Glyph mark={props.depth() ? "⑂" : "message"} />}>
              <Glyph mark={hasError() ? "diagnostics" : "◷"} class={hasError() ? "text-danger" : "text-warn"} />
            </If>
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
              {props.searchResult() && props.parentTitle() ? `${props.parentTitle()} / ` : ""}{conversation().title}
            </Text>
            <If when={props.collapsed() && props.descendants() > 0}>
              <Text testID={`branch-hidden-${conversation().id}`} class="text-(--size-caption) text-subtle tabular-nums">{String(props.descendants())}</Text>
            </If>
            <If when={props.meta?.()}>
              <Text class="text-(--size-caption) font-mono tabular-nums text-subtle">
                {props.meta?.() ?? ""}
              </Text>
            </If>
            <If when={unseen() > 0 && !active()}>
              <Text class="text-(--size-caption) tabular-nums text-subtle">{String(unseen())}</Text>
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
          class="flex-1 min-w-0 h-9 px-2 text-(--size-label) text-ink"
        />
      </If>
      <Press
        testID={`branch-snooze-${conversation().id}`}
        label={`${snoozed() ? t("sidebar.wake") : t("sidebar.snoozed")} · ${conversation().title}`}
        onPress={() => props.store.setSnoozed(conversation().id, !snoozed())}
        class={`h-7 shrink-0 rounded-(--radius-control) ${snoozed() ? "px-1.5 mr-1 bg-surface" : `w-7 mr-1 ${active() ? "opacity-70 hover:opacity-100" : "opacity-0 hover:opacity-100 focus-visible:opacity-100"}`}`}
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
      class="flex-row items-start gap-1 rounded-(--radius-control) hover:bg-hover"
      style={{ ...motion.style, ...transitionStyle("background-color", "fast") }}
    >
      <Press
        onPress={props.onUse}
        testID="parked-use"
        label={t("a11y.putBack")}
        class="flex-1 min-w-0 px-2 py-1.5 justify-start"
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
        class="w-5 h-5 shrink-0 mt-1"
      >
        <Glyph mark="×" class="w-3 h-3" />
      </Press>
    </View>
  );
}
