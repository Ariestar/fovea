import { effect, List, signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import type { InputRef, ListRef } from "nsh";
import { Dot, Glyph, Press } from "./atoms";
import { conversationKey, reentryIndex } from "../model";
import type { ChatMessage, Run, RunNote } from "../model";
import type { FoveaStore } from "../store";

type Row =
  | { kind: "message"; key: string; message: ChatMessage; index: number; dim: boolean }
  | { kind: "divider"; key: string; count: number }
  | { kind: "run"; key: string; run: Run }
  | { kind: "note"; key: string; note: RunNote };

export interface ConversationProps {
  store: FoveaStore;
  onOpenBranch: (seed: { messageId?: string } | null) => void;
  onOpenConnect: () => void;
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
    messages.forEach((message, index) => {
      if (index === dividerAt) {
        result.push({
          kind: "divider",
          key: `divider-${index}`,
          count: messages.length - dividerAt,
        });
      }
      result.push({
        kind: "message",
        key: message.id,
        message,
        index,
        dim: dividerAt >= 0 && index < dividerAt,
      });
    });
    if (dividerAt === messages.length && dividerAt >= 0) {
      result.push({ kind: "divider", key: `divider-${dividerAt}`, count: 0 });
    }
    if (run) result.push({ kind: "run", key: `run-${run.id}`, run });
    for (const note of notes) {
      result.push({ kind: "note", key: note.id, note });
    }
    return result;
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
            contentClass="px-[18px] pt-[6px] pb-[14px]"
            estimatedItemSize={96}
            initialScrollAtEnd
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 80 }}
            onScrollEnd={rememberPosition}
            ref={(node) => {
              listRef = node;
            }}
            header={<ConversationOrigin store={store} onShowEvidence={props.onShowEvidence} />}
          >
            {(row) => <RowCell store={store} row={row} onOpenBranch={props.onOpenBranch} />}
          </List>
        }
      >
        <EmptyState
          store={store}
          online={store.connection() === "online"}
          onOpenBranch={() => props.onOpenBranch(null)}
          onOpenConnect={props.onOpenConnect}
          onShowEvidence={props.onShowEvidence}
        />
      </If>

      <View class="shrink-0 px-[18px] pb-[calc(env(keyboard-inset-height)+8px)] items-center">
        <View class="w-full max-w-[800px] flex-col gap-[6px]">
          <If when={store.notice()}>
            <Press
              onPress={() => store.dismissNotice()}
              class="justify-start px-[8px] py-[4px] bg-surface"
            >
              <Text class="text-[10.5px] text-muted flex-1" style={{ numberOfLines: 2 }}>
                {store.notice() ?? ""}
              </Text>
              <Text class="text-[9px] text-muted-2">×</Text>
            </Press>
          </If>

          <View class="rounded-[12px] border border-rule bg-card px-[10px] pt-[8px] pb-[7px] gap-[6px]">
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
              placeholder={placeholder(store)}
              class="w-full min-h-[38px] max-h-[160px] text-[12.5px] text-ink"
              style={{ backgroundColor: "transparent" }}
              scrollbar={false}
            />
            <View class="flex-row items-center gap-[6px]">
              <Press
                onPress={() => agentOpen.set(true)}
                label="选择 agent"
                testID="agent-chip"
                class="h-[24px] px-[7px] border border-rule-soft"
              >
                <Glyph mark="◇" />
                <Text class="ml-[5px] text-[10px] text-muted" style={{ numberOfLines: 1 }}>
                  {agentLabel(store)}
                </Text>
                <Text class="ml-[4px] text-[8.5px] text-muted-2">▾</Text>
              </Press>
              <View class="flex-1" />
              <Press
                onPress={() => {
                  const text = store.draft();
                  if (!text.trim()) return;
                  store.addStash(text, "输入框");
                  const key = store.draftKey();
                  if (key) store.setDraft(key, "");
                }}
                label="暂存想法"
                testID="composer-stash"
                class="h-[24px] px-[8px]"
              >
                <Glyph mark="◫" />
                <Text class="ml-[4px] text-[10px] text-muted">暂存</Text>
              </Press>
              <If
                when={activeRun()}
                else={
                  <Press
                    onPress={() => {
                      inputRef?.commitComposition();
                      setTimeout(() => submitText(store.draft()), 0);
                    }}
                    label={store.connection() === "online" ? "发送" : "存入暂存"}
                    testID="send"
                    class="h-[26px] px-[11px] bg-ink"
                  >
                    <Text class="text-[11px] text-background font-medium">
                      {store.connection() === "online" ? "发送" : "暂存"}
                    </Text>
                    <Text class="ml-[5px] text-[11px] text-background">↑</Text>
                  </Press>
                }
              >
                <Press
                  onPress={() => store.cancelRun()}
                  label="取消当前回复"
                  testID="cancel-run"
                  class="h-[26px] px-[10px] border border-rule-soft"
                >
                  <Dot tone="run" />
                  <Text class="ml-[5px] text-[10.5px] text-ink">
                    {activeRun()?.status === "cancelling" ? "取消中…" : "取消"}
                  </Text>
                </Press>
              </If>
            </View>
          </View>
          <View class="flex-row items-center px-[2px]">
            <Text class="text-[9.5px] text-muted-2 font-mono">
              {store.connection() === "online"
                ? activeRun()
                  ? "回复未结束 · 可取消"
                  : "Enter 发送 · Shift+Enter 换行"
                : "离线 · 输入会存入本机暂存"}
            </Text>
            <View class="flex-1" />
            <Press onPress={props.onShowEvidence} class="h-[20px] px-[4px]">
              <Text class="text-[9.5px] font-mono text-muted-2">上下文与证据</Text>
            </Press>
          </View>
        </View>
      </View>

      <Dialog
        open={agentOpen()}
        onOpenChange={(event) => agentOpen.set(event.open)}
        class="w-[92%] max-w-[420px] rounded-[14px] border border-rule bg-card p-[14px] gap-[8px]"
        backdropClass="bg-black/30"
      >
        <View class="flex-row items-center gap-[6px]">
          <Glyph mark="◇" />
          <Text class="text-[12.5px] font-semibold text-ink flex-1">这次由谁接手</Text>
          <Press onPress={() => agentOpen.set(false)} label="关闭" class="w-[24px] h-[24px]">
            <Glyph mark="×" />
          </Press>
        </View>
        <Text class="text-[10.5px] text-muted leading-[1.6]">
          选 agent 才会执行；选「仅记录」时消息只保存到这条分支，不会有回复。
        </Text>
        <Press
          onPress={() => {
            store.selectAgent(null);
            agentOpen.set(false);
          }}
          class={`h-[34px] px-[9px] justify-start ${store.selectedAgentId() === null ? "bg-surface" : ""}`}
        >
          <Dot tone={store.selectedAgentId() === null ? "ok" : "idle"} />
          <View class="ml-[8px] flex-col flex-1">
            <Text class="text-[11.5px] text-ink">仅记录，不执行</Text>
            <Text class="text-[9.5px] text-muted-2">自由输入不需要仓库，也不需要 agent</Text>
          </View>
        </Press>
        <Each of={store.agents()} key={(agent) => agent.id}>
          {(agent) => (
            <Press
              onPress={() => {
                store.selectAgent(agent().id);
                agentOpen.set(false);
              }}
              class={`h-[34px] px-[9px] justify-start ${store.selectedAgentId() === agent().id ? "bg-surface" : ""}`}
            >
              <Dot tone={store.selectedAgentId() === agent().id ? "ok" : "idle"} />
              <View class="ml-[8px] flex-col flex-1">
                <Text class="text-[11.5px] text-ink">{agent().name}</Text>
                <Text class="text-[9.5px] text-muted-2 font-mono">{agent().id}</Text>
              </View>
            </Press>
          )}
        </Each>
        <If when={store.agents().length === 0}>
          <Text class="text-[10.5px] text-muted-2 leading-[1.6]">
            这个 Home 没有配置 agent。你仍可以自由记录想法，稍后再让 agent 接手。
          </Text>
        </If>
      </Dialog>
    </View>
  );
}

function placeholder(store: FoveaStore): string {
  if (store.connection() !== "online") return "离线 · 写下想法，发送会存入本机暂存";
  const agent = store.agent();
  if (!agent) return "写在这条分支里；当前仅记录，不执行";
  return `写给 ${agent.name}…`;
}

function agentLabel(store: FoveaStore): string {
  if (store.connection() !== "online") return "离线 · 仅记录";
  const agent = store.agent();
  return agent ? agent.name : "仅记录";
}

function ConversationOrigin(props: { store: FoveaStore; onShowEvidence: () => void }) {
  const store = props.store;
  const conversation = () => store.conversation();
  const parent = () => store.parentOf();
  const context = () => {
    const key = store.key();
    return key ? store.branchContexts()[key] ?? null : null;
  };
  return (
    <If when={parent()}>
      <View class="flex-col gap-[4px] pt-[6px] pb-[10px]">
        <View class="flex-row items-center gap-[6px]">
          <Glyph mark="⑂" />
          <Text class="text-[10px] font-mono text-muted-2">承自</Text>
          <Press
            onPress={() => {
              const source = parent();
              if (source) void store.selectConversation(source.id);
            }}
            class="h-[22px] px-[6px] bg-surface"
          >
            <Text class="text-[10.5px] text-ink" style={{ numberOfLines: 1 }}>
              {parent()?.title ?? ""}
            </Text>
          </Press>
          <If when={context()}>
            <Text class="text-[10px] text-muted-2">
              选带 {context()?.picked.length ?? 0} 条上下文
            </Text>
          </If>
          <View class="flex-1" />
          <Press onPress={props.onShowEvidence} class="h-[20px] px-[4px]">
            <Text class="text-[9.5px] font-mono text-muted-2">查看来源</Text>
          </Press>
        </View>
        <Text class="text-[10px] text-muted-2 leading-[1.5]">
          {conversation()?.title ?? ""} 有自己的对话与结果；原分支保持不变。
        </Text>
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
  const run = () => props.row() as Extract<Row, { kind: "run" }>;
  const note = () => props.row() as Extract<Row, { kind: "note" }>;

  return (
    <View>
      <If when={kind() === "divider"}>
        <DividerRow store={props.store} count={() => divider().count} />
      </If>
      <If when={kind() === "message"}>
        <MessageRow
          store={props.store}
          message={() => message().message}
          dim={() => message().dim}
          onBranch={() => props.onOpenBranch({ messageId: message().message.id })}
          agentName={() => props.store.agent()?.name ?? "Agent"}
        />
      </If>
      <If when={kind() === "run"}>
        <RunRow store={props.store} run={() => run().run} />
      </If>
      <If when={kind() === "note"}>
        <NoteRow store={props.store} note={() => note().note} />
      </If>
    </View>
  );
}

function DividerRow(props: { store: FoveaStore; count: () => number }) {
  return (
    <View class="flex-row items-center gap-[8px] py-[12px]">
      <View class="flex-1 h-px bg-rule-soft" />
      <Glyph mark="◷" />
      <Text class="text-[9.5px] font-mono text-muted-2">
        {props.count() > 0 ? `你离开后 · ${props.count()} 条新消息` : "你离开的位置"}
      </Text>
      <Press
        onPress={() => props.store.clearReentry()}
        label="清除离开标记"
        class="h-[20px] px-[5px]"
      >
        <Text class="text-[9.5px] text-muted">继续</Text>
      </Press>
      <View class="flex-1 h-px bg-rule-soft" />
    </View>
  );
}

function MessageRow(props: {
  store: FoveaStore;
  message: () => ChatMessage;
  dim: () => boolean;
  onBranch: () => void;
  agentName: () => string;
}) {
  return (
    <If
      when={props.message().role === "user"}
      else={
        <View class="flex-col py-[6px]" style={{ opacity: props.dim() ? 0.5 : 1 }}>
          <View class="flex-row items-center gap-[6px] mb-[2px]">
            <Dot tone="ok" class="opacity-70" />
            <Text class="text-[9px] font-mono text-muted-2">{props.agentName()}</Text>
            <View class="flex-1" />
            <Press
              onPress={props.onBranch}
              label="从这条回复分叉"
              testID={`branch-${props.message().id}`}
              class="h-[18px] px-[3px]"
            >
              <Text class="text-[9px] font-mono text-muted-2">分叉</Text>
            </Press>
          </View>
          <View selectable>
            <Text class="text-[12.8px] leading-[1.7] text-ink">{props.message().text}</Text>
          </View>
        </View>
      }
    >
      <View class="flex-col items-end py-[5px]" style={{ opacity: props.dim() ? 0.5 : 1 }}>
        <View class="flex-row items-center gap-[6px] mb-[3px]">
          <Text class="text-[9px] font-mono text-muted-2">
            {props.message().pending ? "发送中…" : "你"}
          </Text>
          <Press
            onPress={props.onBranch}
            label="从这条消息分叉"
            testID={`branch-${props.message().id}`}
            class="h-[18px] px-[3px]"
          >
            <Text class="text-[9px] font-mono text-muted-2">分叉</Text>
          </Press>
        </View>
        <View class="max-w-[86%] rounded-[12px] border border-rule-soft bg-bubble px-[11px] py-[7px]">
          <View selectable>
            <Text class="text-[12.5px] leading-[1.65] text-ink">{props.message().text}</Text>
          </View>
        </View>
      </View>
    </If>
  );
}

function RunRow(props: { store: FoveaStore; run: () => Run }) {
  return (
    <View class="flex-col py-[6px]">
      <View class="flex-row items-center gap-[6px] mb-[2px]">
        <Dot tone="run" />
        <Text class="text-[9px] font-mono text-muted-2">{props.run().agentName}</Text>
        <Text class="text-[9px] font-mono text-muted-2">
          {props.run().status === "cancelling" ? "正在取消…" : "正在写"}
        </Text>
        <View class="flex-1" />
        <Press
          onPress={() => props.store.cancelRun()}
          label="取消回复"
          class="h-[20px] px-[6px] border border-rule-soft"
        >
          <Text class="text-[9.5px] text-muted">取消</Text>
        </Press>
      </View>
      <View selectable>
        <Text class="text-[12.8px] leading-[1.7] text-ink">
          {props.run().text.length > 0 ? props.run().text : "…"}
        </Text>
      </View>
    </View>
  );
}

function NoteRow(props: { store: FoveaStore; note: () => RunNote }) {
  const warn = () => props.note().kind === "error" || props.note().kind === "disconnected";
  return (
    <View class="flex-row items-start gap-[6px] py-[5px]">
      <Dot tone={warn() ? "error" : "idle"} class="mt-[4px]" />
      <View class="flex-col flex-1">
        <Text class={`text-[10.5px] ${warn() ? "text-danger" : "text-muted-2"}`}>
          {props.note().message}
        </Text>
        <Text class="text-[9px] font-mono text-muted-2">仅本机显示的运行状态</Text>
      </View>
      <Press onPress={() => props.store.dismissNotes()} label="清除这条状态" class="h-[20px] px-[4px]">
        <Text class="text-[9.5px] text-muted-2">×</Text>
      </Press>
    </View>
  );
}

function EmptyState(props: {
  store: FoveaStore;
  online: boolean;
  onOpenBranch: () => void;
  onOpenConnect: () => void;
  onShowEvidence: () => void;
}) {
  return (
    <View class="flex-1 min-h-0 flex-col">
      <View class="pt-[6px] px-[18px]">
        <ConversationOrigin store={props.store} onShowEvidence={props.onShowEvidence} />
      </View>
      <View class="flex-1 items-center justify-center px-[24px] gap-[10px]">
        <Text class="text-[13px] text-ink font-medium">
          {props.online ? "这个分支还是空的" : "想法不需要工作目录"}
        </Text>
        <Text class="text-[11px] text-muted text-center leading-[1.7] max-w-[360px]">
          {props.online
            ? "在下方写下第一句话。发送给 agent 才会执行；选「仅记录」时只保存文字。"
            : "连上 fovead 之前，输入会安静地存进本机暂存；不会冒充任何回复。"}
        </Text>
        <View class="flex-row items-center gap-[6px]">
          <Press
            onPress={props.onOpenBranch}
            label="新建空白分支"
            class="h-[28px] px-[10px] border border-rule-soft"
          >
            <Text class="text-[10.5px] text-muted">＋ 空白分支</Text>
          </Press>
          <If when={!props.online}>
            <Press
              onPress={props.onOpenConnect}
              label="连接 fovead"
              class="h-[28px] px-[10px] bg-ink"
            >
              <Text class="text-[10.5px] text-background">连接 fovead</Text>
            </Press>
          </If>
        </View>
      </View>
    </View>
  );
}
