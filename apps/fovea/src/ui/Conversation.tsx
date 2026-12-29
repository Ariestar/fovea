import { Canvas, effect, List, signal, Text, token, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import type { CanvasRenderingContext2D, CanvasSize, InputRef, ListRef } from "nsh";
import { Dot, Glyph, Press } from "./atoms";
import { isReadingLayout, MessageBody } from "./MessageBody";
import { conversationKey, reentryIndex } from "../model";
import type { ChatMessage, Conversation as ConversationInfo, Run, RunNote } from "../model";
import type { FoveaStore } from "../store";
import { contentMax } from "../theme";

type RowDraft =
  | { kind: "message"; key: string; message: ChatMessage; index: number; dim: boolean }
  | { kind: "fork"; key: string; child: ConversationInfo; dim: boolean }
  | { kind: "divider"; key: string; count: number; dim: boolean }
  | { kind: "run"; key: string; run: Run; dim: boolean }
  | { kind: "note"; key: string; note: RunNote; dim: boolean };
type Row = RowDraft & { first: boolean; last: boolean };

export interface ConversationProps {
  store: FoveaStore;
  onOpenBranch: (seed: { messageId?: string } | null) => void;
  onShowEvidence: () => void;
  compact: boolean;
}

export function Conversation(props: ConversationProps) {
  const store = props.store;
  let listRef: ListRef | null = null;
  let inputRef: InputRef | null = null;
  const agentOpen = signal(false);
  let restoredKey: string | null = null;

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

  const activeRun = () => store.currentRun();
  const canSend = () => store.draft().trim().length > 0;

  const submitText = (text: string) => {
    if (!text.trim()) return;
    void store.send(text);
  };

  return (
    <View class="flex-1 min-w-0 flex-col bg-background">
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
                <ConversationOrigin store={store} onShowEvidence={props.onShowEvidence} />
              </View>
            }
          >
            {(row) => <RowCell store={store} row={row} onOpenBranch={props.onOpenBranch} />}
          </List>
        }
      >
        <View testID="blank-line" class="flex-1 w-full self-center px-5 justify-end" style={{ maxWidth: 680 }}>
          <ConversationOrigin store={store} onShowEvidence={props.onShowEvidence} />
        </View>
      </If>

      <View class="shrink-0 items-center bg-background px-[16px] pt-[4px] pb-[calc(env(keyboard-inset-height)+12px)]">
        <View class="w-full flex-col gap-[8px]" style={{ maxWidth: rows().length ? contentMax : 680 }}>
          <If when={store.notice()}>
            <Press
              onPress={() => store.dismissNotice()}
              label="关闭提示"
              class="justify-start gap-[8px] px-[10px] py-[7px] bg-surface"
            >
              <Text class="flex-1 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 2 }}>
                {store.notice() ?? ""}
              </Text>
              <Glyph mark="×" />
            </Press>
          </If>

          <View class="rounded-(--radius-panel) border border-rule bg-card px-[16px] pt-[14px] pb-3 gap-2 focus-within:border-ring">
            <Input
              testID="composer"
              ref={(node) => {
                inputRef = node;
              }}
              value={store.draft()}
              onChange={(event) => {
                const key = store.draftKey();
                if (key) store.setDraft(key, event.value);
              }}
              onSubmit={(event) => submitText(event.text)}
              multiline
              submitBehavior="submit"
              returnKeyType="send"
              placeholder={placeholder(store)}
              class="w-full min-h-[44px] max-h-[180px] bg-card text-(--size-body) leading-[1.6] text-ink placeholder:text-subtle caret-ink"
              scrollbar={false}
            />
            <View class="flex-row items-center gap-[6px]">
              <If when={store.connection() === "online"}>
              <Press
                onPress={() => agentOpen.set(true)}
                label="选择 agent"
                testID="agent-chip"
                class="h-[32px] px-[9px] bg-surface min-w-0 max-w-[55%]"
              >
                <Glyph mark="◇" />
                <Text
                  class="ml-[6px] shrink min-w-0 text-(--size-label) text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {agentLabel(store)}
                </Text>
                <Text class="ml-[4px] text-(--size-caption) text-subtle">▾</Text>
              </Press>
              </If>
              <View class="flex-1" />
              <If when={store.connection() === "online" || !!activeRun()}>
                <Press
                  onPress={() => {
                    const text = store.draft();
                    if (!text.trim()) return;
                    store.addStash(text, "输入框");
                    const key = store.draftKey();
                    if (key) store.setDraft(key, "");
                  }}
                  disabled={!canSend()}
                  label="暂存想法"
                  testID="composer-stash"
                  class="h-[32px] px-[9px]"
                >
                  <Glyph mark="◫" />
                  <Text class="ml-[5px] text-(--size-label) text-muted-foreground">暂存</Text>
                </Press>
              </If>
              <If
                when={activeRun()}
                else={
                  <Press
                    onPress={() => {
                      inputRef?.commitComposition();
                      setTimeout(() => submitText(store.draft()), 0);
                    }}
                    disabled={!canSend()}
                    label={store.connection() === "online" ? "发送" : "存入暂存"}
                    testID="send"
                    class="h-[32px] px-[12px] bg-ink"
                  >
                    <Text class="text-(--size-label) text-background font-medium">
                      {store.connection() === "online" ? "发送" : "暂存"}
                    </Text>
                    <Text class="ml-[5px] text-(--size-label) text-background">↑</Text>
                  </Press>
                }
              >
                <Press
                  onPress={() => store.cancelRun()}
                  label="取消当前回复"
                  testID="cancel-run"
                  class="h-[32px] px-[10px] border border-rule-soft"
                >
                  <Dot tone="run" />
                  <Text class="ml-[6px] text-(--size-label) text-ink">
                    {activeRun()?.status === "cancelling" ? "取消中…" : "取消"}
                  </Text>
                </Press>
              </If>
            </View>
          </View>
        </View>
      </View>

      <If when={!props.compact && rows().length === 0}><View class="flex-1" /></If>

      <Dialog
        open={agentOpen()}
        onOpenChange={(event) => agentOpen.set(event.open)}
        accessibilityLabel="选择 agent"
        class="w-[92%] max-w-[420px] rounded-(--radius-panel) border border-rule bg-card p-[16px] gap-[10px]"
        backdropClass="bg-scrim/30"
      >
        <View class="flex-row items-center gap-[8px]">
          <Glyph mark="◇" />
          <Text class="flex-1 text-(--size-title) font-semibold text-ink">选择 Agent</Text>
          <Press onPress={() => agentOpen.set(false)} label="关闭" class="w-[28px] h-[28px]">
            <Glyph mark="×" />
          </Press>
        </View>
        <Press
          onPress={() => {
            store.selectAgent(null);
            agentOpen.set(false);
          }}
          class={`min-h-[44px] px-[10px] py-[8px] justify-start ${store.selectedAgentId() === null ? "bg-surface" : ""}`}
        >
          <Dot tone={store.selectedAgentId() === null ? "ok" : "idle"} />
          <View class="ml-[10px] flex-col flex-1">
            <Text class="text-(--size-label) text-ink">仅记录，不执行</Text>
          </View>
        </Press>
        <Each of={store.agents()} key={(agent) => agent.id}>
          {(agent) => (
            <Press
              onPress={() => {
                store.selectAgent(agent().id);
                agentOpen.set(false);
              }}
              class={`min-h-[44px] px-[10px] py-[8px] justify-start ${store.selectedAgentId() === agent().id ? "bg-surface" : ""}`}
            >
              <Dot tone={store.selectedAgentId() === agent().id ? "ok" : "idle"} />
              <View class="ml-[10px] flex-col flex-1">
                <Text class="text-(--size-label) text-ink">{agent().name}</Text>
              </View>
            </Press>
          )}
        </Each>
        <If when={store.agents().length === 0}>
          <Text class="text-(--size-label) text-muted-foreground leading-[1.6]">
            暂无可用 Agent
          </Text>
        </If>
      </Dialog>
    </View>
  );
}

function placeholder(store: FoveaStore): string {
  if (store.connection() !== "online") return "写下一个想法…";
  const agent = store.agent();
  if (!agent) return "写下一个想法…";
  return `写给 ${agent.name}…`;
}

function agentLabel(store: FoveaStore): string {
  if (store.connection() !== "online") return "仅记录";
  const agent = store.agent();
  return agent ? agent.name : "仅记录";
}

function ConversationOrigin(props: { store: FoveaStore; onShowEvidence: () => void }) {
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
  onOpenBranch: (seed: { messageId?: string } | null) => void;
}) {
  const kind = () => props.row().kind;
  const divider = () => props.row() as Extract<Row, { kind: "divider" }>;
  const message = () => props.row() as Extract<Row, { kind: "message" }>;
  const fork = () => props.row() as Extract<Row, { kind: "fork" }>;
  const run = () => props.row() as Extract<Row, { kind: "run" }>;
  const note = () => props.row() as Extract<Row, { kind: "note" }>;

  return (
    <View class="w-full self-center" style={{ maxWidth: contentMax }}>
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
              onBranch={() => props.onOpenBranch({ messageId: message().message.id })}
              agentName={() => props.store.agent()?.name ?? "Agent"}
            />
          </If>
          <If when={kind() === "fork"}>
            <ForkRow store={props.store} child={() => fork().child} />
          </If>
          <If when={kind() === "run"}>
            <RunRow store={props.store} run={() => run().run} />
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

function BranchButton(props: { onPress: () => void; label: string; testID: string }) {
  return (
    <Press onPress={props.onPress} label={props.label} testID={props.testID} class="h-[24px] px-[6px]">
      <Text class="text-(--size-caption) text-muted-foreground">分叉</Text>
    </Press>
  );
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

function MessageRow(props: {
  store: FoveaStore;
  message: () => ChatMessage;
  onBranch: () => void;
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
            <BranchButton
              onPress={props.onBranch}
              label="从这条回复分叉"
              testID={`branch-${props.message().id}`}
            />
          </View>
          <MessageBody text={() => props.message().text} />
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
              <BranchButton
                onPress={props.onBranch}
                label="从这条消息分叉"
                testID={`branch-${props.message().id}`}
              />
            </View>
            <View class="max-w-[86%] rounded-(--radius-panel) border border-rule-soft bg-bubble px-[12px] py-[9px]">
              <MessageBody text={() => props.message().text} />
            </View>
          </View>
        }
      >
        <View class="flex-col py-[8px]">
          <View class="flex-row items-center gap-[8px] mb-[4px]">
            <Text class="text-(--size-caption) font-medium text-muted-foreground">你</Text>
            <View class="flex-1" />
            <BranchButton
              onPress={props.onBranch}
              label="从这条消息分叉"
              testID={`branch-${props.message().id}`}
            />
          </View>
          <MessageBody text={() => props.message().text} />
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

function RunRow(props: { store: FoveaStore; run: () => Run }) {
  return (
    <View class="flex-col py-[8px]">
      <View class="flex-row items-center gap-[8px] mb-[4px]">
        <Dot tone="run" />
        <Text class="text-(--size-caption) font-medium text-muted-foreground">{props.run().agentName}</Text>
        <Text class="text-(--size-caption) text-subtle">
          {props.run().status === "cancelling" ? "正在取消…" : "正在写"}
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
      <If
        when={props.run().text.length > 0}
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
