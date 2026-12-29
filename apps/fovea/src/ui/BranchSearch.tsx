import { View } from "nsh";
import { Input } from "nsh/base";
import { Glyph, Press } from "./atoms";
import { createPresence, transitionStyle } from "./motion";
import type { Conversation, ConversationNode } from "../model";

/** One branch row the sidebar shows, with why it is shown. */
export interface BranchRow {
  node: ConversationNode;
  hasChildren: boolean;
  /** Its title contains the search query (false without one). */
  matched: boolean;
  /** Shown only as the ancestor of a search match. */
  context: boolean;
}

/** Resolves parents and child counts over the conversations that exist. */
function relations(conversations: readonly Conversation[]): {
  parents: Map<string, string | null>;
  children: Map<string, number>;
} {
  const ids = new Set(conversations.map((conversation) => conversation.id));
  const parents = new Map<string, string | null>();
  const children = new Map<string, number>();
  for (const conversation of conversations) {
    const parent = conversation.parentId && ids.has(conversation.parentId) ? conversation.parentId : null;
    parents.set(conversation.id, parent);
    if (parent) children.set(parent, (children.get(parent) ?? 0) + 1);
  }
  return { parents, children };
}

/** The conversation and every ancestor above it, by id. */
export function branchPath(
  conversations: readonly Conversation[],
  conversationId: string | null,
): Set<string> {
  const path = new Set<string>();
  if (!conversationId) return path;
  const { parents } = relations(conversations);
  let cursor: string | null = conversationId;
  while (cursor && parents.has(cursor) && !path.has(cursor)) {
    path.add(cursor);
    cursor = parents.get(cursor) ?? null;
  }
  return path;
}

/**
 * The rows in view for the current query and folded subtrees. A search shows
 * matches with their ancestors, ignoring what is folded; without one, the
 * children of folded branches stay hidden.
 */
export function visibleBranches(
  nodes: readonly ConversationNode[],
  conversations: readonly Conversation[],
  collapsed: readonly string[],
  query: string,
): BranchRow[] {
  const { parents, children } = relations(conversations);
  const needle = query.trim().toLowerCase();
  if (needle) {
    const matched = new Set<string>();
    for (const node of nodes) {
      if (node.conversation.title.toLowerCase().includes(needle)) matched.add(node.conversation.id);
    }
    const shown = new Set(matched);
    for (const id of matched) {
      let parent = parents.get(id) ?? null;
      while (parent && !shown.has(parent)) {
        shown.add(parent);
        parent = parents.get(parent) ?? null;
      }
    }
    return nodes
      .filter((node) => shown.has(node.conversation.id))
      .map((node) => ({
        node,
        hasChildren: (children.get(node.conversation.id) ?? 0) > 0,
        matched: matched.has(node.conversation.id),
        context: !matched.has(node.conversation.id),
      }));
  }
  const closed = new Set(collapsed);
  const hidden = new Set<string>();
  const rows: BranchRow[] = [];
  for (const node of nodes) {
    const id = node.conversation.id;
    const parent = parents.get(id) ?? null;
    if (parent && (closed.has(parent) || hidden.has(parent))) {
      hidden.add(id);
      continue;
    }
    rows.push({
      node,
      hasChildren: (children.get(id) ?? 0) > 0,
      matched: false,
      context: false,
    });
  }
  return rows;
}

/** The branch search field: a native input with a clear button while it holds text. */
export function BranchSearch(props: { query: () => string; onChange: (value: string) => void }) {
  const clear = createPresence(() => props.query().length > 0, {
    enter: "pop",
    exit: "fade",
    enterSpeed: "instant",
    exitSpeed: "instant",
  });
  return (
    <View
      class="flex-row items-center gap-[4px] h-[32px] px-[8px] rounded-(--radius-control) border border-rule-soft bg-card focus-within:border-ring"
      style={transitionStyle("border-color, background-color", "fast")}
    >
      <Input
        testID="branch-search"
        accessibilityLabel="搜索分支"
        value={props.query()}
        onChange={(event) => props.onChange(event.value)}
        placeholder="搜索分支"
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
        class="flex-1 min-w-0 self-stretch bg-card text-(--size-label) text-ink placeholder:text-subtle caret-ink"
      />
      <If when={clear.mounted()}>
        <Press
          testID="branch-search-clear"
          label="清除搜索"
          onPress={() => props.onChange("")}
          style={clear.motion.style}
          class="w-[22px] h-[22px] shrink-0"
        >
          <Glyph mark="×" />
        </Press>
      </If>
    </View>
  );
}
