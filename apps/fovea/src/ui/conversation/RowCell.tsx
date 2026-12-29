import { Text, View } from "nsh";
import type { ContextMenuEvent } from "nsh";
import { Dot, Glyph, Press } from "../atoms";
import { isReadingLayout, MessageBody } from "../MessageBody";
import { MergeRow } from "./MergeRow";
import { PersistedRunMeta, PersistedRunRow, RunBlock } from "./RunBlock";
import { Topology } from "./Topology";
import type { Row } from "./rows";
import type {
  ChatMessage,
  Conversation as ConversationInfo,
  PersistedRun,
  RunNote,
} from "../../model";
import type { FoveaStore } from "../../store";
import { contentMax } from "../../theme";

/**
 * One List cell. The accessor changes when the cell is recycled, so every
 * branch and field is read through it — never captured once at mount.
 */
export function RowCell(props: {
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
  const history = () => props.row() as Extract<Row, { kind: "history" }>;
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
        <Topology row={props.row} />
        <View class="flex-1 min-w-0">
          <If when={kind() === "divider"}>
            <DividerRow store={props.store} count={() => divider().count} />
          </If>
          <If when={kind() === "message"}>
            <MessageRow
              store={props.store}
              message={() => message().message}
              run={() => message().run}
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
            <RunBlock
              store={props.store}
              run={() => run().run}
              expandedTools={props.expandedTools}
              onToggleTool={props.onToggleTool}
            />
          </If>
          <If when={kind() === "note"}>
            <NoteRow store={props.store} note={() => note().note} />
          </If>
          <If when={kind() === "history"}>
            <PersistedRunRow run={() => history().run} />
          </If>
        </View>
      </View>
    </View>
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
  run?: () => PersistedRun | undefined;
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
          <If when={props.run?.()}>
            <PersistedRunMeta run={() => props.run!() as PersistedRun} />
          </If>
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
