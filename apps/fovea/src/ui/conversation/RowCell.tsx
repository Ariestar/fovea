import { reduceMotion, Text, View } from "nsh";
import { DiffView } from "nsh/base";
import type { ContextMenuEvent } from "nsh";
import { Glyph, IconButton, Press } from "../atoms";
import { branchTransition, enterMotion, transitionStyle } from "../motion";
import { isReadingLayout, MessageBody } from "../MessageBody";
import { PermissionCard } from "../Composer";
import { MergeRow } from "./MergeRow";
import { persistedStatus, PlanCard, ToolRow, RunSummary, RunDiffView, PersistedRunMeta, PersistedRunRow, RunBlock } from "./RunBlock";
import { Topology, ForkMarkers } from "./Topology";
import type { ForkMarker, Row } from "./rows";
import type {
  ChatMessage,
  Conversation as ConversationInfo,
  PersistedRun,
  RunNote,
  Run,
} from "../../model";
import type { FoveaStore } from "../../store";
import { dimLevels } from "../../theme";
import { t } from "nsh/i18n";

/**
 * One List cell. The accessor changes when the cell is recycled, so every
 * branch and field is read through it — never captured once at mount.
 */
export function RowCell(props: {
  store: FoveaStore;
  row: () => Row;
  armedMessageId: () => string | null;
  spotDim: (row: Row) => boolean;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (callId: string, value?: boolean) => void;
  onToggleBranch: (id: string) => void;
  onToggleForks: (key: string) => void;
  onMessageContextMenu: (messageId: string, event: ContextMenuEvent) => void;
  onOpenMessageMenu: (messageId: string) => void;
  onRowLayout?: (key: string, height: number) => void;
}) {
  const kind = () => props.row().kind;
  const divider = () => props.row() as Extract<Row, { kind: "divider" }>;
  const message = () => props.row() as Extract<Row, { kind: "message" }>;
  const fork = () => props.row() as Extract<Row, { kind: "fork" }>;
  const eventRow = () => props.row() as Extract<Row, { kind: "execution" }>;
  const live = () => {
    const row = props.row();
    if (row.kind !== "execution" || row.persisted) return null;
    const active = props.store.runs()[row.runId];
    return active?.conversationId === row.branch && active.workspaceId === props.store.workspaceId() ? active : null;
  };
  const merge = () => props.row() as Extract<Row, { kind: "merge" }>;
  const run = () => props.row() as Extract<Row, { kind: "run" }>;
  const note = () => props.row() as Extract<Row, { kind: "note" }>;
  const history = () => props.row() as Extract<Row, { kind: "history" }>;
  const armed = () =>
    kind() === "message" && props.armedMessageId() === message().message.id;
  const runningTail = () => {
    const row = props.row();
    return row.kind === "execution" && row.nested === true && row.persisted === undefined &&
      row.track?.nestEnd === true && !row.track.nestRejoin;
  };

  return (
    <View
      testID={kind() === "message" ? `message-${message().message.id}` : undefined}
      focusable={kind() === "message"}
      class={`w-full self-center rounded-(--radius-control) ${armed() ? "bg-surface" : ""}`}
      style={{
        maxWidth: props.store.chatWidth(),
        opacity: props.spotDim(props.row()) ? dimLevels.quiet : props.row().dim ? 0.5 : 1,
        ...transitionStyle("background-color, opacity", "normal"),
      }}
      onLayout={(event) => {
        props.onRowLayout?.(props.row().key, event.bounds.size.height);
      }}
      onContextMenu={(event) => {
        if (kind() !== "message") return;
        props.onMessageContextMenu(message().message.id, event);
      }}
      onMouseUp={(event) => {
        if (kind() === "message" && event.button === "left") props.store.lastFocusedMessageId.set(message().message.id);
      }}
      onFocus={() => {
        if (kind() !== "message") return;
        props.store.lastFocusedMessageId.set(message().message.id);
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
      <View class="flex-row items-stretch">
        <Topology row={props.row} live={live} />
        <View class={`flex-1 min-w-0 ${runningTail() ? "pb-2" : ""}`}>
          <If when={kind() === "divider"}>
            <DividerRow store={props.store} count={() => divider().count} />
          </If>
          <If when={kind() === "message"}>
            <MessageRow
              store={props.store}
              markers={() => message().markers} onToggleForks={props.onToggleForks}
              message={() => message().message}
              run={() => message().run}
              expandedTools={props.expandedTools}
              onToggleTool={props.onToggleTool}
              armed={armed}
              onContextMenu={(event) => props.onMessageContextMenu(message().message.id, event)}
            />
          </If>
          <If when={kind() === "fork"}>
            <ForkRow store={props.store} child={() => fork().child} expanded={() => fork().expanded}
              markers={() => fork().markers} onToggleForks={props.onToggleForks}
              onToggle={() => props.onToggleBranch(fork().child.id)} />
          </If>
          <If when={kind() === "activity"}>
            <ActivityRow store={props.store} row={() => props.row() as Extract<Row, { kind: "activity" }>}
              expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
          </If>
          <If when={kind() === "execution"}>
            <RunEventRow store={props.store} row={eventRow} live={live}
              expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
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
              answerOnly={() => run().answerOnly === true}
            />
          </If>
          <If when={kind() === "note"}>
            <NoteRow store={props.store} note={() => note().note} />
          </If>
          <If when={kind() === "history"}>
            <PersistedRunRow run={() => history().run} store={props.store}
              showMeta={() => history().includeMeta !== false}
              expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
          </If>
        </View>
      </View>
    </View>
  );
}

function DividerRow(props: { store: FoveaStore; count: () => number }) {
  return (
    <View class="flex-row items-center gap-2.5 py-3.5">
      <View class="flex-1 h-px bg-rule-soft" />
      <Glyph mark="◷" />
      <Text class="text-(--size-caption) text-muted-foreground">
        {props.count() > 0 ? t("conversation.sinceLeft", { count: props.count() }) : t("conversation.leftAt")}
      </Text>
      <Press
        onPress={() => props.store.clearReentry()}
        label={t("conversation.clearMarker")}
        class="h-[26px] px-2"
      >
        <Text class="text-(--size-caption) text-muted-foreground">{t("conversation.continue")}</Text>
      </Press>
      <View class="flex-1 h-px bg-rule-soft" />
    </View>
  );
}

function ArmBadge(props: { messageId: () => string }) {
  const motion = enterMotion("fromLeft", "normal");
  return (
    <View
      testID={`fork-arm-${props.messageId()}`}
      sharedBounds={reduceMotion() ? undefined : `fork-context:${props.messageId()}`}
      sharedResize="clip"
      sharedTransition={branchTransition.back}
      class="ml-auto flex-row items-center gap-1.5 rounded-full bg-primary px-2 py-0.5"
      style={motion.style}
    >
      <Glyph mark="⑂" class="text-primary-foreground" />
      <Text class="text-(--size-caption) font-medium text-primary-foreground">{t("row.releaseFork")}</Text>
    </View>
  );
}

function MessageRow(props: {
  store: FoveaStore;
  markers: () => ForkMarker[] | undefined;
  onToggleForks: (id: string) => void;
  message: () => ChatMessage;
  run?: () => PersistedRun | undefined;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (id: string, value?: boolean) => void;
  armed: () => boolean;
  onContextMenu: (event: ContextMenuEvent) => void;
}) {
  const markers = () => (
    <If when={props.markers()}>
      {(items) => <ForkMarkers items={items} onToggle={props.onToggleForks} />}
    </If>
  );
  const motion = enterMotion("rise", "normal");
  return (
    <If
      when={props.message().role === "user"}
      else={
        <View class="flex-col pt-2 pb-6" style={motion.style}>
          <If when={props.markers()?.length || props.armed()}>
            <View class="w-full flex-row items-center gap-2 mb-1.5">
              {markers()}
              <If when={props.armed()}><ArmBadge messageId={() => props.message().id} /></If>
            </View>
          </If>
          <If when={props.run?.()}>
            <PersistedRunMeta run={() => props.run!() as PersistedRun} store={props.store}
              expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
          </If>
          <MessageBody text={() => props.message().text} onContextMenu={props.onContextMenu} />
        </View>
      }
    >
      <If
        when={isReadingLayout(props.message().text)}
        else={
          <View class="flex-col items-end pt-2 pb-4" style={motion.style}>
            <View class="w-full flex-row items-center gap-2 mb-1.5">
              {markers()}
              <View class="flex-1" />
              <Text class="text-(--size-caption) text-subtle">
                {props.message().pending ? t("conversation.sending") : t("common.you")}
              </Text>
              <If when={props.armed()}>
                <ArmBadge messageId={() => props.message().id} />
              </If>
            </View>
            <View class="max-w-[86%] rounded-(--radius-panel) bg-bubble px-4 py-2.5">
              <MessageBody text={() => props.message().text} emphasis onContextMenu={props.onContextMenu} />
            </View>
          </View>
        }
      >
        <View class="flex-col pt-2 pb-4" style={motion.style}>
          <View class="w-full flex-row items-center gap-2 mb-1.5">
            {markers()}
            <Text class="text-(--size-caption) font-medium text-muted-foreground">{t("common.you")}</Text>
            <View class="flex-1" />
            <If when={props.armed()}>
              <ArmBadge messageId={() => props.message().id} />
            </If>
          </View>
          <MessageBody text={() => props.message().text} emphasis onContextMenu={props.onContextMenu} />
        </View>
      </If>
    </If>
  );
}

function ActivityRow(props: {
  row: () => Extract<Row, { kind: "activity" }>;
  store: FoveaStore;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (id: string, value?: boolean) => void;
}) {
  const row = props.row;
  const run = () => row().run;
  const agentName = () => row().live
    ? (run() as Run).agentName
    : props.store.agents().find((agent) => agent.id === run().agentId)?.name;
  return (
    <View testID={row().live ? `run-summary-${row().runId}` : `persisted-run-meta-${row().runId}`} class="flex-col pb-1">
      <If when={!row().live}>
        <RunDiffView store={props.store} runId={() => row().runId}
          testIDPrefix="persisted-run-diff-view" height={160} class="mb-1" />
      </If>
      <RunSummary store={props.store} run={run} live={() => row().live} agentName={agentName}
        expandedTools={props.expandedTools} onToggleTool={props.onToggleTool} />
    </View>
  );
}

function RunEventRow(props: {
  row: () => Extract<Row, { kind: "execution" }>;
  store: FoveaStore;
  live: () => Run | null;
  expandedTools: () => Record<string, boolean>;
  onToggleTool: (id: string, value?: boolean) => void;
}) {
  const row = props.row;
  const active = props.live;
  const saved = () => row().persisted;
  const run = () => saved() ?? active();
  const name = () => active()?.agentName ?? props.store.agents().find((agent) => agent.id === saved()?.agentId)?.name;
  const event = () => row().event;
  const detailKey = () => row().nested === true ? `${row().runId}:${row().item}` : row().key;
  const detailOpen = () => Boolean(props.expandedTools()[detailKey()]);
  const toggleDetail = () => props.onToggleTool(detailKey());
  return (
    <If when={run()}>
      {(value) => (
        <View testID={row().nested === true && event() === "tool" ? `tool-step-${row().item}` : undefined} class="min-w-0">
          <If when={event() === "agent"}>
            <View testID={`execution-${row().runId}`} class="min-h-9 flex-row items-center gap-2">
              <If when={name()}>
                <Text class="shrink min-w-0 text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>{name()}</Text>
              </If>
              <If when={saved()}>
                {(record) => <Text class="text-(--size-caption) text-muted-foreground">{persistedStatus(record().status).label}</Text>}
              </If>
              <If when={active()}>
                {(current) => (
                  <View class="flex-1 min-w-0 flex-row items-center gap-1">
                    <Text class="flex-1 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {current().status === "cancelling" ? t("conversation.cancelling") : t("status.running")}
                    </Text>
                    <Press size="xs" label={t("conversation.cancelReply")} disabled={current().status === "cancelling"}
                      onPress={() => props.store.cancelRun(current().id)}>
                      <Text class="text-(--size-caption) text-muted-foreground">{t("common.stop")}</Text>
                    </Press>
                  </View>
                )}
              </If>
            </View>
          </If>
          <If when={event() === "plan" ? value().plan : null}>
            {(plan) => <PlanCard plan={plan} />}
          </If>
          <If when={event() === "tool" ? value().tools.find((tool) => tool.callId === row().item) : null}>
            {(tool) => <ToolRow tracked tool={tool} expanded={detailOpen} onToggle={toggleDetail} />}
          </If>
          <If when={event() === "permission" ? active()?.permissions.find((prompt) => prompt.requestId === row().item) : null}>
            {(prompt) => <PermissionCard store={props.store} prompt={prompt} runId={() => row().runId}
              agentName={() => active()!.agentName} cancelling={() => active()?.status === "cancelling"} />}
          </If>
          <If when={event() === "diff"}>
            <Press testID={`execution-diff-${row().runId}`} label="Diff" size="xs" class="self-start h-8"
              expanded={detailOpen()} disclosure onPress={() => {
                if (!detailOpen() && props.store.runDiffs()[row().runId] === undefined) void props.store.loadRunDiff(row().runId);
                toggleDetail();
              }}>
              <Text class="text-(--size-label) text-ink">Diff</Text>
            </Press>
            <If when={detailOpen() && props.store.runDiffs()[row().runId] !== undefined}>
              <View testID={`execution-patch-${row().runId}`} class="h-[180px] overflow-hidden rounded-(--radius-inner)">
                <DiffView patch={props.store.runDiffs()[row().runId]!} layout={props.store.gitDiffLayout()}
                  ignoreWhitespace={props.store.gitIgnoreWhitespace()} fontSize={12} lineHeight={18} />
              </View>
            </If>
          </If>
          <If when={event() === "result"}>
            <View testID={`execution-result-${row().runId}`} class="py-2">
              <If when={value().text}><MessageBody text={() => value().text} streaming={!!active()} /></If>
              <If when={saved()?.error}><Text class="text-(--size-label) text-danger">{saved()?.error}</Text></If>
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

function ForkRow(props: {
  store: FoveaStore;
  child: () => ConversationInfo;
  markers: () => ForkMarker[] | undefined;
  onToggleForks: (id: string) => void;
  expanded: () => boolean;
  onToggle: () => void;
}) {
  const key = () => props.store.key(null, props.child().id)!;
  const cursor = () => props.store.runHistory()[key()];
  const error = () => props.store.branchHistoryErrors()[key()];
  const online = () => props.store.connection() === "online";
  return (
    <View
      testID={`fork-row-${props.child().id}`}
      class="flex-col"
    >
      <View class="flex-row items-center min-h-10">
        <Press testID={`branch-activity-${props.child().id}`} size="xs" class="w-7 h-8"
          expanded={props.expanded()} disclosure label={t("run.branchActivity", { title: props.child().title })}
          onPress={props.onToggle}>
          <Glyph mark="›" style={{ transform: props.expanded() ? "rotate(90deg)" : "rotate(0deg)", ...transitionStyle("transform", "fast") }} />
        </Press>
        <Press
          onPress={() => {
            const child = props.child();
            void props.store.selectConversation(child.id);
          }}
          label={props.child().title}
          testID={`fork-${props.child().id}`}
          class="flex-1 min-w-0 h-9 px-1 gap-1.5 justify-start"
        >
          <View
            sharedElement={reduceMotion() ? undefined : `fork:${props.child().id}`}
            sharedTransition={branchTransition.back}
          >
            <Glyph mark="⑂" />
          </View>
          <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.child().title}
          </Text>
        </Press>
        <If when={props.markers()}>
          {(items) => <ForkMarkers items={items} onToggle={props.onToggleForks} />}
        </If>
      </View>
      <If when={props.expanded()}>
        <If when={error()}>
          <Text class="text-(--size-caption) text-danger">{error()}</Text>
          <Press size="xs" label={t("common.retry")} disabled={!online()}
            onPress={() => void props.store.loadRuns(props.store.workspaceId()!, props.child().id)}>
            <Text>{t("common.retry")}</Text>
          </Press>
        </If>
        <If when={!error() && !cursor()}>
          <Text class="text-(--size-caption) text-subtle">{online() ? t("run.historyLoading") : t("settings.state.offline")}</Text>
        </If>
        <If when={cursor()?.hasMore}>
          <Press size="xs" label={t("run.historyOlder")} disabled={!online() || cursor()?.loading}
            onPress={() => void props.store.loadOlderRuns(props.store.workspaceId(), props.child().id)}>
            <Text class="text-(--size-caption) text-muted-foreground">{t("run.historyOlder")}</Text>
          </Press>
        </If>
        <If when={cursor() && !error() && !props.store.persistedRunsFor(props.child().id).length && !props.store.runFor(props.child().id)}>
          <Text class="text-(--size-caption) text-subtle">{t("run.historyEmpty")}</Text>
        </If>
      </If>
    </View>
  );
}

function NoteRow(props: { store: FoveaStore; note: () => RunNote }) {
  const warn = () => props.note().kind === "error" || props.note().kind === "disconnected";
  const retryText = () => {
    const messages = props.store.currentMessages();
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === "user") return messages[index].text;
    }
    return null;
  };
  const canRetry = () =>
    warn() &&
    props.store.connection() === "online" &&
    !props.store.currentRun() &&
    Boolean(retryText());
  return (
    <View class="flex-row items-start gap-2 py-1.5">
      <Text class={`flex-1 text-(--size-label) leading-[1.6] ${warn() ? "text-danger" : "text-muted-foreground"}`}>
        {props.note().message}
      </Text>
      <If when={canRetry()}>
        <Press
          testID="note-retry"
          onPress={() => {
            const text = retryText();
            if (!text) return;
            props.store.dismissNotes();
            void props.store.send(text);
          }}
          label={t("row.retry")}
          class="h-[24px] px-2 rounded-(--radius-control) border border-rule-soft bg-surface"
        >
          <Text class="text-(--size-caption) text-ink">{t("row.retry")}</Text>
        </Press>
      </If>
      <IconButton
        small
        mark="×"
        label={t("row.dismiss")}
        onPress={() => props.store.dismissNotes()}
      />
    </View>
  );
}
