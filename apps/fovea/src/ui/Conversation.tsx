import { Canvas, effect, List, Scroll, signal, Text, token, View } from "nsh";
import type {
  CanvasRenderingContext2D,
  CanvasSize,
  ContextMenuEvent,
  ListRef,
  MouseEvent,
  Point,
} from "nsh";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { Composer } from "./Composer";
import { isForkDrag, openMessageMenu } from "./ContextMenu";
import { isReadingLayout, MessageBody } from "./MessageBody";
import { conversationKey, reentryIndex } from "../model";
import type {
  ChatMessage,
  Conversation as ConversationInfo,
  ConversationMerge,
  PlanEntry,
  Run,
  RunNote,
  ToolCall,
} from "../model";
import type { FoveaStore } from "../store";
import { contentMax } from "../theme";

type RowDraft =
  | { kind: "message"; key: string; message: ChatMessage; index: number; dim: boolean }
  | { kind: "fork"; key: string; child: ConversationInfo; dim: boolean }
  | { kind: "divider"; key: string; count: number; dim: boolean }
  | { kind: "merge"; key: string; merge: ConversationMerge; dim: boolean }
  | { kind: "run"; key: string; run: Run; dim: boolean }
  | { kind: "note"; key: string; note: RunNote; dim: boolean };
type Row = RowDraft & { first: boolean; last: boolean };

export interface ConversationProps {
  store: FoveaStore;
  onOpenBranch: (seed: { messageId?: string } | null) => void;
  onShowEvidence: () => void;
  compact: boolean;
  /** Opens the Park panel when the composer has no draft (supplied by Shell). */
  onOpenPark?: () => void;
  /** Opens the Merge into parent confirmation for a child branch. */
  onMergeParent?: () => void;
}

interface ForkGesture {
  startX: number;
  startY: number;
  messageId: string;
  armed: boolean;
}

export function Conversation(props: ConversationProps) {
  const store = props.store;
  let listRef: ListRef | null = null;
  let restoredKey: string | null = null;
  let gesture: ForkGesture | null = null;
  const armedMessageId = signal<string | null>(null);
  const expandedTools = signal<Record<string, boolean>>({});

  const rows = (): Row[] => {
    const home = store.homeId();
    const conversationId = store.conversationId();
    if (!home || !conversationId) return [];
    const key = conversationKey(home, conversationId);
    const messages = store.messagesFor(home, conversationId);
    const reentry = store.reentry();
    const active = reentry && reentry.key === key ? reentry : null;
    const dividerAt = active ? reentryIndex(active.seenCount, messages) : -1;
    const run = store.runs()[key] ?? null;
    const notes = store.notes()[key] ?? [];
    const result: Row[] = [];
    const push = (row: RowDraft) => {
      result.push({ ...row, first: false, last: false });
    };

    // Real child branches attach to the parent message they forked from.
    const messageIndex = new Map(messages.map((message, index) => [message.id, index]));
    const forksByMessage = new Map<string, ConversationInfo[]>();
    const trailingForks: ConversationInfo[] = [];
    for (const child of store.conversations()) {
      if (child.parentId !== conversationId || child.id === conversationId) continue;
      let anchor = -1;
      for (const id of child.contextMessageIds) {
        const index = messageIndex.get(id);
        if (index !== undefined && index > anchor) anchor = index;
      }
      if (anchor >= 0) {
        const anchorId = messages[anchor].id;
        const siblings = forksByMessage.get(anchorId) ?? [];
        siblings.push(child);
        forksByMessage.set(anchorId, siblings);
      } else if (child.contextMessageIds.length === 0) {
        trailingForks.push(child);
      }
    }
    const pushForks = (children: ConversationInfo[] | undefined, dim: boolean) => {
      if (!children) return;
      for (const child of children) {
        push({ kind: "fork", key: `fork-${child.id}`, child, dim });
      }
    };

    messages.forEach((message, index) => {
      const dim = dividerAt >= 0 && index < dividerAt;
      if (index === dividerAt) {
        push({ kind: "divider", key: `divider-${index}`, count: messages.length - dividerAt, dim: false });
      }
      push({ kind: "message", key: message.id, message, index, dim });
      pushForks(forksByMessage.get(message.id), dim);
    });
    if (dividerAt === messages.length && dividerAt >= 0) {
      push({ kind: "divider", key: `divider-${dividerAt}`, count: 0, dim: false });
    }
    pushForks(trailingForks, false);
    for (const merge of store.mergesFor(conversationId)) {
      push({ kind: "merge", key: `merge-${merge.id}`, merge, dim: false });
    }
    if (run) push({ kind: "run", key: `run-${run.id}`, run, dim: false });
    for (const note of notes) {
      push({ kind: "note", key: note.id, note, dim: false });
    }
    return result.map((row, index) => ({
      ...row,
      first: index === 0,
      last: index === result.length - 1,
    }));
  };

  effect(() => {
    const key = store.key();
    expandedTools.set({});
    if (!key) {
      restoredKey = null;
      return;
    }
    const loaded = store.messages()[key];
    if (!loaded) return;
    if (restoredKey === key) return;
    restoredKey = key;
    const conversationId = store.conversationId();
    const reentry = store.reentry();
    requestAnimationFrame(() => {
      const ref = listRef;
      if (!ref) return;
      if (reentry && reentry.key === key && reentry.seenCount < loaded.length) {
        ref.scrollToIndex({ index: reentry.seenCount, viewPosition: 0.08, animated: false });
        return;
      }
      const position = store.readingPosition(conversationId);
      if (position) {
        ref.scrollToIndex({
          index: position.index,
          viewOffset: -position.offset,
          animated: false,
        });
      } else {
        ref.scrollToEnd({ animated: false });
      }
    });
  });

  const rememberPosition = () => {
    const ref = listRef;
    const key = store.key();
    if (!ref || !key) return;
    void ref
      .measureScrollPosition()
      .then((position) => {
        if (position && store.key() === key) store.saveReadingPosition(key, position);
      })
      .catch(() => {
        // The list may have gone or changed; the next scroll end tries again.
      });
  };

  const clearGesture = () => {
    gesture = null;
    armedMessageId.set(null);
  };
  const parkFromMenu = () => {
    if (props.onOpenPark) {
      props.onOpenPark();
      return;
    }
    if (store.parkDraft("消息菜单")) return;
    store.showNotice("写点内容再 Park，或从侧栏打开 Park 面板");
  };
  const openMenu = (messageId: string, at?: Point) => {
    openMessageMenu({
      ...(at ? { at } : {}),
      canBranch: store.connection() === "online" && store.conversation() !== null,
      onForkMessage: () => {
        store.beginBranch(messageId);
        if (store.draftParentId() && store.conversationId() === null) {
          store.showNotice("已开出子 Agent 草稿 · 基于这条消息");
        }
      },
      onBlankBranch: () => {
        store.beginBranch();
        if (store.draftParentId() && store.conversationId() === null) {
          store.showNotice("已开出空白子分支草稿");
        }
      },
      onPark: parkFromMenu,
    });
  };
  const beginRightPress = (messageId: string, event: ContextMenuEvent) => {
    if (event.pointerType === null) {
      // Keyboard (Shift+F10 / Menu key) or assistive technology: no drag.
      openMenu(messageId);
      return;
    }
    gesture = {
      startX: event.pagePosition.x,
      startY: event.pagePosition.y,
      messageId,
      armed: false,
    };
    armedMessageId.set(null);
  };
  const onPaneMouseMove = (event: MouseEvent) => {
    const active = gesture;
    if (!active) return;
    if (event.pressedButton !== "right") {
      if (event.pressedButton === null || event.pressedButton === "left") clearGesture();
      return;
    }
    const armed = isForkDrag(
      { x: active.startX, y: active.startY },
      event.pagePosition,
    );
    if (armed !== active.armed) {
      active.armed = armed;
      armedMessageId.set(armed ? active.messageId : null);
    }
  };
  const onPaneMouseUp = (event: MouseEvent) => {
    const active = gesture;
    if (!active) return;
    if (event.button !== "right") {
      if (event.button !== null) clearGesture();
      return;
    }
    const armed = isForkDrag(
      { x: active.startX, y: active.startY },
      event.pagePosition,
    );
    clearGesture();
    if (armed) {
      if (store.connection() === "online" && store.conversation() !== null) {
        store.beginBranch(active.messageId);
        if (store.draftParentId() && store.conversationId() === null) {
          store.showNotice("已开出子 Agent 草稿 · 基于这条消息");
        }
      } else {
        store.showNotice("连接后才能从这条消息分出子 Agent");
      }
      return;
    }
    openMenu(active.messageId, event.pagePosition);
  };
  const toggleTool = (callId: string) => {
    expandedTools.update((all) => ({ ...all, [callId]: !all[callId] }));
  };

  return (
    <View
      class="flex-1 min-w-0 flex-col bg-background"
      onMouseMove={onPaneMouseMove}
      onMouseUp={onPaneMouseUp}
      onMouseLeave={clearGesture}
    >
      <If
        when={rows().length === 0}
        else={
          <List
            testID="transcript"
            each={rows()}
            keyExtractor={(row) => row.key}
            class="flex-1"
            contentClass="px-[16px] pt-[8px] pb-[16px]"
            estimatedItemSize={96}
            initialScrollAtEnd
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 80 }}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            onScrollEnd={rememberPosition}
            ref={(node) => {
              listRef = node;
            }}
            header={
              <View class="w-full self-center" style={{ maxWidth: contentMax }}>
                <ConversationOrigin
                  store={store}
                  onShowEvidence={props.onShowEvidence}
                  onMergeParent={props.onMergeParent}
                />
              </View>
            }
          >
            {(row) => (
              <RowCell
                store={store}
                row={row}
                armedMessageId={armedMessageId}
                expandedTools={expandedTools}
                onToggleTool={toggleTool}
                onMessageContextMenu={beginRightPress}
                onOpenMessageMenu={(messageId) => openMenu(messageId)}
              />
            )}
          </List>
        }
      >
        <View testID="blank-line" class="flex-1 w-full self-center px-5 justify-end" style={{ maxWidth: 680 }}>
          <ConversationOrigin
            store={store}
            onShowEvidence={props.onShowEvidence}
            onMergeParent={props.onMergeParent}
          />
        </View>
      </If>

      <View class="shrink-0 items-center bg-background px-[16px] pt-[4px] pb-[calc(env(keyboard-inset-height)+12px)]">
        <View class="w-full flex-col gap-[8px]" style={{ maxWidth: rows().length ? contentMax : 680 }}>
          <Composer store={store} compact={props.compact} onOpenPark={props.onOpenPark} />
        </View>
      </View>

      <If when={!props.compact && rows().length === 0}><View class="flex-1" /></If>
    </View>
  );
}

function ConversationOrigin(props: {
  store: FoveaStore;
  onShowEvidence: () => void;
  onMergeParent?: () => void;
}) {
  const store = props.store;
  const parent = () => store.parentOf();
  return (
    <If when={parent()}>
      <View class="flex-col gap-[6px] pt-[4px] pb-[12px]">
        <View class="flex-row items-center gap-[8px]">
          <Glyph mark="⑂" />
          <Text class="text-(--size-caption) text-muted-foreground">承自</Text>
          <Press
            onPress={() => {
              const source = parent();
              if (source) void store.selectConversation(source.id);
            }}
            class="h-[28px] px-[8px] bg-surface max-w-[55%] min-w-0"
          >
            <Text class="shrink min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
              {parent()?.title ?? ""}
            </Text>
          </Press>
          <View class="flex-1" />
          <If when={props.onMergeParent}>
            <Press
              onPress={() => props.onMergeParent?.()}
              testID="merge-into-parent"
              label="Merge into parent"
              class="h-[28px] px-[8px] border border-rule-soft"
            >
              <Text class="text-(--size-caption) text-muted-foreground">Merge into parent</Text>
            </Press>
          </If>
          <Press onPress={props.onShowEvidence} class="h-[28px] px-[6px]">
            <Text class="text-(--size-caption) text-muted-foreground">查看来源</Text>
          </Press>
        </View>
      </View>
    </If>
  );
}

/**
 * One List cell. The accessor changes when the cell is recycled, so every
 * branch and field is read through it — never captured once at mount.
 */
function RowCell(props: {
  store: FoveaStore;
  row: () => Row;
  armedMessageId: () => string | null;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (callId: string) => void;
  onMessageContextMenu: (messageId: string, event: ContextMenuEvent) => void;
  onOpenMessageMenu: (messageId: string) => void;
}) {
  const kind = () => props.row().kind;
  const divider = () => props.row() as Extract<Row, { kind: "divider" }>;
  const message = () => props.row() as Extract<Row, { kind: "message" }>;
  const fork = () => props.row() as Extract<Row, { kind: "fork" }>;
  const merge = () => props.row() as Extract<Row, { kind: "merge" }>;
  const run = () => props.row() as Extract<Row, { kind: "run" }>;
  const note = () => props.row() as Extract<Row, { kind: "note" }>;
  const armed = () =>
    kind() === "message" && props.armedMessageId() === message().message.id;

  return (
    <View
      testID={kind() === "message" ? `message-${message().message.id}` : undefined}
      focusable={kind() === "message"}
      class={`w-full self-center rounded-(--radius-control) ${armed() ? "bg-surface" : ""}`}
      style={{ maxWidth: contentMax }}
      onContextMenu={(event) => {
        if (kind() !== "message") return;
        props.onMessageContextMenu(message().message.id, event);
      }}
      onKeyDown={(event) => {
        if (kind() !== "message") return;
        if (
          event.key === "ContextMenu" ||
          (event.key === "F10" && event.modifiers.shift)
        ) {
          props.onOpenMessageMenu(message().message.id);
        }
      }}
    >
      <View class="flex-row items-stretch" style={{ opacity: props.row().dim ? 0.5 : 1 }}>
        <Canvas
          class="w-[34px] shrink-0 self-stretch"
          accessible={false}
          accessibilityElementsHidden
          draw={(cx, size) => drawTopology(cx, size, props.row())}
        />
        <View class="flex-1 min-w-0">
          <If when={kind() === "divider"}>
            <DividerRow store={props.store} count={() => divider().count} />
          </If>
          <If when={kind() === "message"}>
            <MessageRow
              store={props.store}
              message={() => message().message}
              armed={armed}
              onContextMenu={(event) => props.onMessageContextMenu(message().message.id, event)}
              agentName={() => props.store.agent()?.name ?? "Agent"}
            />
          </If>
          <If when={kind() === "fork"}>
            <ForkRow store={props.store} child={() => fork().child} />
          </If>
          <If when={kind() === "merge"}>
            <MergeRow store={props.store} merge={() => merge().merge} />
          </If>
          <If when={kind() === "run"}>
            <RunRow
              store={props.store}
              run={() => run().run}
              expandedTools={props.expandedTools}
              onToggleTool={props.onToggleTool}
            />
          </If>
          <If when={kind() === "note"}>
            <NoteRow store={props.store} note={() => note().note} />
          </If>
        </View>
      </View>
    </View>
  );
}

/** The main axis, a message's node, and branch curves drawn per virtualized row. */
const GUTTER_W = 34;
const AXIS_X = 13;
const LANE_X = 25;
const NODE_Y = 20;

function drawTopology(cx: CanvasRenderingContext2D, size: CanvasSize, row: Row) {
  const height = size.height;
  if (height <= 0) return;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  const line = (color: string, width: number) => {
    cx.strokeStyle = color;
    cx.lineWidth = width;
  };

  if (row.kind === "fork") {
    if (!row.last) {
      cx.beginPath();
      cx.moveTo(AXIS_X, 0);
      cx.lineTo(AXIS_X, height);
      line(token("rule"), 1.25);
      cx.stroke();
    }
    const midY = height / 2;
    cx.save();
    cx.globalAlpha = 0.8;
    cx.beginPath();
    cx.moveTo(AXIS_X, 0);
    cx.bezierCurveTo(AXIS_X, midY * 0.55, LANE_X - 8, midY, LANE_X, midY);
    line(token("subtle"), 1.25);
    cx.stroke();
    cx.beginPath();
    cx.moveTo(LANE_X, midY);
    cx.lineTo(GUTTER_W, midY);
    cx.stroke();
    cx.restore();
    cx.beginPath();
    cx.arc(LANE_X, midY, 3.5, 0, Math.PI * 2);
    cx.fillStyle = token("card");
    cx.fill();
    line(token("ink"), 1.5);
    cx.stroke();
    return;
  }

  const nodeY = Math.min(NODE_Y, height);
  const hasNode = row.kind === "message" || row.kind === "run";
  const top = hasNode && row.first ? nodeY : 0;
  const bottom = hasNode && row.last ? nodeY : height;
  if (bottom > top) {
    cx.beginPath();
    cx.moveTo(AXIS_X, top);
    cx.lineTo(AXIS_X, bottom);
    line(token("rule"), 1.25);
    cx.stroke();
  }
  if (row.kind === "message") {
    cx.beginPath();
    cx.arc(AXIS_X, nodeY, 4.5, 0, Math.PI * 2);
    if (row.message.role === "user") {
      cx.fillStyle = token("card");
      cx.fill();
      line(token("ink"), 2);
      cx.stroke();
    } else {
      cx.fillStyle = token("verified");
      cx.fill();
    }
  } else if (row.kind === "run") {
    cx.save();
    cx.globalAlpha = 0.18;
    cx.beginPath();
    cx.arc(AXIS_X, nodeY, 4.5, 0, Math.PI * 2);
    line(token("warn"), 6);
    cx.stroke();
    cx.restore();
    cx.beginPath();
    cx.arc(AXIS_X, nodeY, 4.5, 0, Math.PI * 2);
    cx.fillStyle = token("warn");
    cx.fill();
  }
}

function DividerRow(props: { store: FoveaStore; count: () => number }) {
  return (
    <View class="flex-row items-center gap-[10px] py-[14px]">
      <View class="flex-1 h-px bg-rule-soft" />
      <Glyph mark="◷" />
      <Text class="text-(--size-caption) text-muted-foreground">
        {props.count() > 0 ? `你离开后 · ${props.count()} 条新消息` : "你离开的位置"}
      </Text>
      <Press
        onPress={() => props.store.clearReentry()}
        label="清除离开标记"
        class="h-[26px] px-[8px]"
      >
        <Text class="text-(--size-caption) text-muted-foreground">继续</Text>
      </Press>
      <View class="flex-1 h-px bg-rule-soft" />
    </View>
  );
}

function ArmBadge(props: { messageId: () => string }) {
  return (
    <View
      testID={`fork-arm-${props.messageId()}`}
      class="ml-auto flex-row items-center gap-[5px] rounded-full bg-ink px-[8px] py-[3px]"
    >
      <Glyph mark="⑂" class="text-background" />
      <Text class="text-(--size-caption) font-medium text-background">松开 → 子 Agent</Text>
    </View>
  );
}

function MessageRow(props: {
  store: FoveaStore;
  message: () => ChatMessage;
  armed: () => boolean;
  onContextMenu: (event: ContextMenuEvent) => void;
  agentName: () => string;
}) {
  return (
    <If
      when={props.message().role === "user"}
      else={
        <View class="flex-col py-[8px]">
          <View class="flex-row items-center gap-[8px] mb-[4px]">
            <Dot tone="ok" />
            <Text class="text-(--size-caption) font-medium text-muted-foreground">{props.agentName()}</Text>
            <View class="flex-1" />
            <If when={props.armed()}>
              <ArmBadge messageId={() => props.message().id} />
            </If>
          </View>
          <MessageBody text={() => props.message().text} onContextMenu={props.onContextMenu} />
        </View>
      }
    >
      <If
        when={isReadingLayout(props.message().text)}
        else={
          <View class="flex-col items-end py-[8px]">
            <View class="flex-row items-center gap-[8px] mb-[4px]">
              <Text class="text-(--size-caption) text-subtle">
                {props.message().pending ? "发送中…" : "你"}
              </Text>
              <If when={props.armed()}>
                <ArmBadge messageId={() => props.message().id} />
              </If>
            </View>
            <View class="max-w-[86%] rounded-(--radius-panel) border border-rule-soft bg-bubble px-[12px] py-[9px]">
              <MessageBody text={() => props.message().text} onContextMenu={props.onContextMenu} />
            </View>
          </View>
        }
      >
        <View class="flex-col py-[8px]">
          <View class="flex-row items-center gap-[8px] mb-[4px]">
            <Text class="text-(--size-caption) font-medium text-muted-foreground">你</Text>
            <View class="flex-1" />
            <If when={props.armed()}>
              <ArmBadge messageId={() => props.message().id} />
            </If>
          </View>
          <MessageBody text={() => props.message().text} onContextMenu={props.onContextMenu} />
        </View>
      </If>
    </If>
  );
}

function ForkRow(props: { store: FoveaStore; child: () => ConversationInfo }) {
  return (
    <View class="flex-row items-center py-[5px]">
      <Press
        onPress={() => {
          const child = props.child();
          void props.store.selectConversation(child.id);
        }}
        label={`进入分支：${props.child().title}`}
        testID={`fork-${props.child().id}`}
        class="h-[32px] px-[10px] gap-[6px] justify-start bg-surface max-w-full"
      >
        <Glyph mark="⑂" />
        <Text class="shrink min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
          {props.child().title}
        </Text>
      </Press>
    </View>
  );
}

function MergeRow(props: { store: FoveaStore; merge: () => ConversationMerge }) {
  const source = () =>
    props.store.conversations().find((item) => item.id === props.merge().sourceId) ?? null;
  return (
    <View
      testID={`merge-record-${props.merge().id}`}
      class="flex-col gap-[4px] py-[6px]"
    >
      <View class="flex-row items-center gap-[6px] min-w-0">
        <Badge text="Merge" tone="ok" />
        <Text class="text-(--size-caption) text-muted-foreground">来自</Text>
        <Press
          onPress={() => {
            const item = source();
            if (item) void props.store.selectConversation(item.id);
          }}
          label="打开来源分支"
          class="h-[22px] px-[3px] min-w-0"
        >
          <Text class="shrink min-w-0 text-(--size-caption) text-ink" style={{ numberOfLines: 1 }}>
            {source()?.title ?? props.merge().sourceId}
          </Text>
        </Press>
        <If when={props.merge().messageIds.length > 0}>
          <Text class="shrink text-(--size-caption) font-mono text-subtle">
            {props.merge().messageIds.length} 条消息
          </Text>
        </If>
      </View>
      <View class="rounded-(--radius-control) border border-rule-soft bg-surface px-[10px] py-[8px]">
        <View selectable>
          <Text class="text-(--size-label) leading-[1.6] text-ink">{props.merge().summary}</Text>
        </View>
      </View>
    </View>
  );
}

function planMark(status?: string): string {
  const value = (status ?? "").toLowerCase();
  if (value === "completed" || value === "done") return "✓";
  if (value === "in_progress" || value === "running" || value === "active") return "●";
  if (value === "failed" || value === "error") return "✕";
  return "○";
}
function planStatusClass(status?: string): string {
  const value = (status ?? "").toLowerCase();
  if (value === "completed" || value === "done") return "text-verified";
  if (value === "in_progress" || value === "running" || value === "active") return "text-warn";
  if (value === "failed" || value === "error") return "text-danger";
  return "text-subtle";
}
function toolTone(status?: string): "idle" | "run" | "error" | "ok" {
  const value = (status ?? "").toLowerCase();
  if (value === "completed" || value === "done" || value === "success") return "ok";
  if (value === "failed" || value === "error") return "error";
  if (
    value === "in_progress" ||
    value === "running" ||
    value === "pending" ||
    value === "active"
  ) {
    return "run";
  }
  return "idle";
}
function toolStatusLabel(status?: string): string {
  const value = (status ?? "").toLowerCase();
  if (!value) return "";
  if (value === "pending") return "等待中";
  if (value === "in_progress" || value === "running" || value === "active") return "进行中";
  if (value === "completed" || value === "done" || value === "success") return "完成";
  if (value === "failed" || value === "error") return "失败";
  if (value === "cancelled" || value === "canceled") return "已取消";
  return status ?? "";
}

function PlanCard(props: { plan: () => PlanEntry[] }) {
  return (
    <View
      testID="plan"
      class="mb-[8px] flex-col gap-[5px] rounded-(--radius-control) border border-rule-soft bg-surface px-[10px] py-[8px]"
    >
      <Text class="text-(--size-caption) font-mono text-subtle">Plan</Text>
      <Each of={props.plan()} key="index">
        {(entry) => (
          <View class="flex-row items-start gap-[6px]">
            <Text class={`w-[12px] text-(--size-label) ${planStatusClass(entry().status)}`}>
              {planMark(entry().status)}
            </Text>
            <Text class="flex-1 text-(--size-label) leading-[1.5] text-ink">
              {entry().content}
            </Text>
            <If when={entry().priority}>
              <Text class="text-(--size-caption) font-mono text-subtle">
                {entry().priority ?? ""}
              </Text>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

function ToolRow(props: {
  tool: () => ToolCall;
  expanded: () => boolean;
  onToggle: () => void;
}) {
  const details = () => props.tool().details ?? "";
  const hasDetails = () => details().trim().length > 0;
  const statusLabel = () => toolStatusLabel(props.tool().status);
  return (
    <View class="flex-col">
      <Press
        testID={`tool-${props.tool().callId}`}
        label={`工具调用：${props.tool().title}`}
        onPress={() => {
          if (hasDetails()) props.onToggle();
        }}
        class="min-h-[30px] px-[6px] py-[4px] justify-start gap-[7px]"
      >
        <Dot tone={toolTone(props.tool().status)} />
        <Text
          class="shrink min-w-0 text-(--size-label) text-ink"
          style={{ numberOfLines: 1 }}
        >
          {props.tool().title}
        </Text>
        <If when={props.tool().kind}>
          <Text
            class="shrink text-(--size-caption) font-mono text-subtle"
            style={{ numberOfLines: 1 }}
          >
            {props.tool().kind ?? ""}
          </Text>
        </If>
        <If when={statusLabel()}>
          <Text
            class="shrink text-(--size-caption) text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {statusLabel()}
          </Text>
        </If>
        <View class="flex-1" />
        <If when={hasDetails()}>
          <Text class="text-(--size-caption) text-subtle">
            {props.expanded() ? "▾" : "▸"}
          </Text>
        </If>
      </Press>
      <If when={props.expanded() && hasDetails()}>
        <View class="mx-[6px] mb-[6px] rounded-(--radius-control) border border-rule-soft bg-surface px-[9px] py-[7px]">
          <Scroll class="max-h-[220px]" contentClass="gap-[2px]">
            <View selectable>
              <Text class="font-mono text-(--size-caption) leading-[1.55] text-muted-foreground">
                {details()}
              </Text>
            </View>
          </Scroll>
        </View>
      </If>
    </View>
  );
}

function RunRow(props: {
  store: FoveaStore;
  run: () => Run;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (callId: string) => void;
}) {
  const run = () => props.run();
  return (
    <View class="flex-col py-[8px]">
      <View class="flex-row items-center gap-[8px] mb-[4px]">
        <Dot tone="run" />
        <Text class="text-(--size-caption) font-medium text-muted-foreground">{run().agentName}</Text>
        <Text class="text-(--size-caption) text-subtle">
          {run().status === "cancelling" ? "正在取消…" : "正在写"}
        </Text>
        <View class="flex-1" />
        <Press
          onPress={() => props.store.cancelRun()}
          label="取消回复"
          class="h-[24px] px-[8px] border border-rule-soft"
        >
          <Text class="text-(--size-caption) text-muted-foreground">取消</Text>
        </Press>
      </View>
      <If when={(run().plan?.length ?? 0) > 0}>
        <PlanCard plan={() => run().plan ?? []} />
      </If>
      <If when={run().tools.length > 0}>
        <View testID="tool-calls" class="mb-[8px] flex-col gap-[3px]">
          <Each of={run().tools} key={(tool) => tool.callId}>
            {(tool) => (
              <ToolRow
                tool={tool}
                expanded={() => Boolean(props.expandedTools()[tool().callId])}
                onToggle={() => props.onToggleTool(tool().callId)}
              />
            )}
          </Each>
        </View>
      </If>
      <If
        when={run().text.length > 0}
        else={<Text class="text-(--size-body) leading-[1.7] text-ink">…</Text>}
      >
        <MessageBody text={() => props.run().text} streaming />
      </If>
    </View>
  );
}

function NoteRow(props: { store: FoveaStore; note: () => RunNote }) {
  const warn = () => props.note().kind === "error" || props.note().kind === "disconnected";
  return (
    <View class="flex-row items-start gap-[8px] py-[6px]">
      <Dot tone={warn() ? "error" : "idle"} class="mt-[7px]" />
      <Text class={`flex-1 text-(--size-label) leading-[1.6] ${warn() ? "text-danger" : "text-muted-foreground"}`}>
        {props.note().message}
      </Text>
      <Press
        onPress={() => props.store.dismissNotes()}
        label="清除这条状态"
        class="w-[24px] h-[24px]"
      >
        <Glyph mark="×" />
      </Press>
    </View>
  );
}
