import { effect, reduceMotion, Scroll, signal, Text, View } from "nsh";
import type { InputRef } from "nsh";
import { DiffView, Input, MenuButton, Popover } from "nsh/base";
import type { Placement } from "nsh/base";
import { Badge, Dot, Glyph, Hairline, Press } from "./atoms";
import { branchTransition, transitionStyle } from "./motion";
import type { AgentInfo, PermissionPrompt } from "../model";
import type { FoveaStore } from "../store";
import { t } from "nsh/i18n";
export interface ComposerProps {
  store: FoveaStore;
  /** Opens the Park panel when the composer is empty (supplied by Shell). */
  onOpenPark: () => void;
  /** Incremented by Shell when a command asks to focus the composer. */
  focusRequest: () => number;
  /** Opens the confirmation for starting a fresh Agent session. */
  onResetSession?: () => void;
}
interface PermissionBadgeInfo {
  text: string;
  tone: "neutral" | "danger" | "warn" | "muted";
  label: string;
}
function permissionInfo(store: FoveaStore): PermissionBadgeInfo {
  if (store.connection() !== "online") {
    return {
      text: t("composer.offline"),
      tone: "muted",
      label: t("composer.offlineHint"),
    };
  }
  const agent = store.agent();
  if (!agent) {
    return {
      text: t("composer.noAgent"),
      tone: "warn",
      label: t("composer.noAgentHint"),
    };
  }
  const mode = store.effectivePermissionMode();
  if (mode === "ask") {
    return {
      text: t("composer.ask"),
      tone: "neutral",
      label: t("composer.askHint"),
    };
  }
  if (mode === "full_access") {
    return {
      text: t("composer.fullAccess"),
      tone: "danger",
      label: t("composer.fullAccessHint"),
    };
  }
  return {
    text: t("composer.permissionUndeclared"),
    tone: "warn",
    label: t("composer.undeclaredHint"),
  };
}
function permissionBadgeClass(tone: PermissionBadgeInfo["tone"]): string {
  if (tone === "danger") return "bg-danger-bg text-danger border border-danger";
  if (tone === "warn") return "bg-warn-bg text-warn border border-rule-soft";
  if (tone === "neutral") return "text-muted-foreground hover:bg-hover/60";
  return "text-subtle";
}
function placeholder(store: FoveaStore): string {
  const agent = store.agent();
  if (store.connection() === "online" && agent) return `Message ${agent.name}…`;
  return "Message agent…";
}
function agentLabel(store: FoveaStore): string {
  const agent = store.agent();
  return agent ? agent.name : t("composer.noAgent");
}
function agentSecondary(agent: AgentInfo): string {
  return agent.model ?? "ACP";
}
function agentPermissionLabel(agent: AgentInfo): string {
  if (agent.permissionMode === "full_access") return t("composer.fullAccess");
  if (agent.permissionMode === "ask") return "Ask";
  return t("composer.permissionUndeclared");
}
function branchLabel(store: FoveaStore): string {
  const conversation = store.conversation();
  if (conversation) return conversation.title;
  const parentId = store.draftParentId();
  if (parentId) {
    const parent = store.conversations().find((item) => item.id === parentId);
    const kind = store.draftContextIds().length > 0 ? t("composer.forkDraft") : t("composer.blankDraft");
    return parent ? t("composer.inheritedFrom", { kind, title: parent.title }) : kind;
  }
  return store.connection() === "online" ? t("composer.newChat") : t("composer.localDraft");
}
function contextLabel(store: FoveaStore): string | null {
  const conversation = store.conversation();
  if (conversation) {
    if (conversation.contextMessageIds.length > 0) {
      return t("composer.contextCount", { count: conversation.contextMessageIds.length });
    }
    const home = store.homeId();
    const count = home ? store.messagesFor(home, conversation.id).length : 0;
    return count > 0 ? t("composer.messageCount", { count }) : null;
  }
  const draftContext = store.draftContextIds().length;
  if (draftContext > 0) return t("composer.contextCount", { count: draftContext });
  return null;
}
function testIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}
function isAllowKind(kind: string): boolean {
  return kind.toLowerCase().includes("allow");
}
function permissionOptionClass(kind: string): string {
  return isAllowKind(kind)
    ? "bg-ink"
    : "border border-rule-soft bg-background";
}
function permissionOptionTextClass(kind: string): string {
  return isAllowKind(kind)
    ? "text-background font-medium"
    : "text-ink font-medium";
}
function permissionOptionKindClass(kind: string): string {
  return isAllowKind(kind)
    ? "text-background opacity-70"
    : "text-subtle";
}

// All composer popovers align to the start edge. Use the resolved side after a flip.
const popoverEdges = {
  top: { origin: "bottom left", axis: "Y", direction: 1 },
  bottom: { origin: "top left", axis: "Y", direction: -1 },
  left: { origin: "right top", axis: "X", direction: 1 },
  right: { origin: "left top", axis: "X", direction: -1 },
};

function popoverMotion() {
  const placement = signal<Placement | null>(null);
  const edge = () => {
    const side = placement();
    return side && popoverEdges[side];
  };
  return {
    onPosition: (event: { placement: Placement }) => placement.set(event.placement),
    onClose: () => placement.set(null),
    popupStyle: () => ({
      ...transitionStyle("opacity, transform", "fast", "enter"),
      transformOrigin: edge()?.origin,
    }),
    // A flip is not known before the first position event. Never start on the wrong side.
    popupStartingStyle: () => reduceMotion() ? undefined : { opacity: 0, transform: "scale(0.97)" },
    popupEndingStyle: () => {
      const side = edge();
      if (!side || reduceMotion()) return undefined;
      return {
        opacity: 0,
        transform: `translate${side.axis}(${side.direction * 4}px) scale(0.98)`,
        ...transitionStyle("opacity, transform", "instant", "exit"),
      };
    },
  };
}

export function Composer(props: ComposerProps) {
  const store = props.store;
  let inputRef: InputRef | null = null;
  let handledFocus = props.focusRequest();
  const agentOpen = signal(false);
  const agentPopoverMotion = popoverMotion();
  effect(() => {
    const request = props.focusRequest();
    if (request === handledFocus) return;
    handledFocus = request;
    inputRef?.focus();
  });
  const online = () => store.connection() === "online";
  const activeRun = () => store.currentRun();
  const cancelling = () => activeRun()?.status === "cancelling";
  const permissions = () => activeRun()?.permissions ?? [];
  const queued = () => store.queuedFor();
  const canSend = () => store.draft().trim().length > 0;
  const forkSource = () => !store.conversationId() && store.draftContextIds().length === 1
    ? store.draftContextIds()[0]
    : null;
  const submitText = (text: string) => {
    if (!text.trim()) return;
    void store.send(text);
  };
  const sendFromButton = () => {
    inputRef?.commitComposition();
    setTimeout(() => submitText(store.draft()), 0);
  };
  const park = () => {
    if (store.parkDraft(t("composer.messageInput"))) return;
    props.onOpenPark();
  };
  const slashPrefix = () => {
    const draft = store.draft();
    if (!draft.startsWith("/") || /\s/.test(draft)) return null;
    return draft.slice(1).toLowerCase();
  };
  const slashMatches = () => {
    const prefix = slashPrefix();
    if (prefix === null) return [];
    const commands = store.commandsForAgent();
    const starts = commands.filter((command) => command.name.toLowerCase().startsWith(prefix));
    const rest = commands.filter(
      (command) =>
        !command.name.toLowerCase().startsWith(prefix) &&
        command.name.toLowerCase().includes(prefix),
    );
    return [...starts, ...rest].slice(0, 6);
  };
  const hasOptionChips = () =>
    store.agentModesForAgent().length > 0 || store.configOptionsForAgent().length > 0;
  const useCommand = (name: string) => {
    const key = store.draftKey();
    if (!key) return;
    store.setDraft(key, `/${name} `);
    inputRef?.focus();
  };
  return (
    <View class="w-full flex-col gap-[8px]">
      <If when={store.notice()}>
        <Press
          onPress={() => store.dismissNotice()}
          label={t("composer.dismissHint")}
          class="justify-start gap-[8px] px-[10px] py-[7px] bg-surface"
        >
          <Text
            class="flex-1 text-(--size-caption) text-muted-foreground"
            style={{ numberOfLines: 2 }}
          >
            {store.notice() ?? ""}
          </Text>
          <Glyph mark="×" />
        </Press>
      </If>

      <If when={permissions().length > 0}>
        <View testID="permission-requests" class="flex-col gap-[6px]">
          <Each of={permissions()} key={(prompt) => prompt.requestId}>
            {(prompt) => (
              <PermissionCard store={store} prompt={prompt} cancelling={cancelling} />
            )}
          </Each>
        </View>
      </If>

      <If when={queued().length > 0}>
        <View testID="queued-prompts" class="flex-col gap-[4px]">
          <Each of={queued()} key={(item) => item.id}>
            {(item) => (
              <View
                testID={`queued-${item().id}`}
                class="flex-row items-center gap-[8px] rounded-(--radius-inner) bg-surface px-[10px] py-[7px]"
              >
                <Glyph mark="◷" />
                <Text
                  class="flex-1 min-w-0 text-(--size-caption) text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {item().text}
                </Text>
                <If when={!activeRun()}>
                  <Press
                    testID={`queued-send-${item().id}`}
                    label={t("composer.sendQueued")}
                    onPress={() => void store.sendQueued(item().id)}
                    class="h-[24px] px-[7px]"
                  >
                    <Text class="text-(--size-caption) text-ink">{t("common.send")}</Text>
                  </Press>
                </If>
                <Press
                  testID={`queued-remove-${item().id}`}
                  label={t("composer.removeQueued")}
                  onPress={() => store.removeQueued(item().id)}
                  class="w-[24px] h-[24px]"
                >
                  <Glyph mark="×" />
                </Press>
              </View>
            )}
          </Each>
        </View>
      </If>

      <View class="rounded-[18px] border border-rule-soft bg-card px-[16px] pt-[14px] pb-[10px] gap-[10px] focus-within:border-ring">
        <Input
          testID="composer"
          accessibilityLabel={t("composer.messageInput")}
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
          class="w-full min-h-[48px] max-h-[180px] bg-card text-(--size-body) leading-[1.65] text-ink placeholder:text-subtle caret-ink"
          scrollbar={false}
        />
        <If when={slashPrefix() !== null && slashMatches().length > 0}>
          <View
            testID="slash-commands"
            class="flex-col gap-[1px] rounded-(--radius-inner) border border-rule-soft bg-surface p-[4px]"
          >
            <Each of={slashMatches()} key={(command) => command.name}>
              {(command) => (
                <Press
                  testID={`slash-command-${command().name}`}
                  label={t("composer.useCommand", { name: command().name })}
                  onPress={() => useCommand(command().name)}
                  class="min-h-[32px] flex-row items-center gap-[8px] px-[8px] rounded-(--radius-control) hover:bg-hover/60"
                  style={transitionStyle("background-color", "fast")}
                >
                  <Text class="shrink-0 text-(--size-label) font-mono text-ink">
                    /{command().name}
                  </Text>
                  <Text
                    class="flex-1 min-w-0 text-(--size-caption) text-subtle"
                    style={{ numberOfLines: 1 }}
                  >
                    {command().description}
                  </Text>
                </Press>
              )}
            </Each>
          </View>
        </If>
        <View
          class={`flex-row items-center gap-[6px] ${hasOptionChips() ? "flex-wrap" : ""}`}
        >
          <PermissionBadge store={store} />
          <ModelChip store={store} />
          <If when={store.agentModesForAgent().length > 0}>
            <ModeChip store={store} />
          </If>
          <ComposerConfigChips store={store} />
          <View class="flex-1 min-w-0" />
          <If when={online()}>
            <Popover
              open={agentOpen()}
              onOpenChange={(event) => agentOpen.set(event.open)}
              placement="top"
              align="start"
              offset={8}
              onPosition={agentPopoverMotion.onPosition}
              onClose={agentPopoverMotion.onClose}
              popupClass="w-[340px] rounded-(--radius-panel) border border-rule bg-popover p-[8px]"
              popupStyle={agentPopoverMotion.popupStyle()}
              popupStartingStyle={agentPopoverMotion.popupStartingStyle()}
              popupEndingStyle={agentPopoverMotion.popupEndingStyle()}
              trigger={
                <Press
                  label={t("composer.chooseAgent")}
                  testID="agent-chip"
                  expanded={agentOpen()}
                  class="h-[28px] px-[8px] min-w-0 max-w-[40%] rounded-full border border-rule-soft bg-surface/60 hover:border-ring"
                  style={transitionStyle("background-color, opacity", "fast")}
                >
                  <Glyph mark="◇" />
                  <Text
                    class="ml-[5px] shrink min-w-0 text-(--size-label) text-muted-foreground"
                    style={{ numberOfLines: 1 }}
                  >
                    {agentLabel(store)}
                  </Text>
                  <Glyph mark="▾" class="ml-[4px]" />
                </Press>
              }
            >
              <View class="flex-col gap-[2px]">
                <View class="flex-row items-center gap-[8px] px-[6px] pt-[2px] pb-[7px]">
                  <Glyph mark="◇" />
                  <Text class="flex-1 text-(--size-title) font-semibold text-ink">Agent scope</Text>
                  <Text class="text-(--size-caption) font-mono text-subtle">
                    {store.agents().length}
                  </Text>
                  <Press
                    onPress={() => agentOpen.set(false)}
                    label={t("composer.closeAgentScope")}
                    class="w-[26px] h-[26px]"
                  >
                    <Glyph mark="×" />
                  </Press>
                </View>
                <Scroll class="max-h-[320px]" contentClass="flex-col gap-[3px]">
                  <Each of={store.agents()} key={(agent) => agent.id}>
                    {(agent) => (
                      <Press
                        testID={`agent-option-${agent().id}`}
                        label={t("composer.chooseAgent")}
                        onPress={() => {
                          store.selectAgent(agent().id);
                          agentOpen.set(false);
                        }}
                        class={`w-full min-h-[56px] px-[8px] py-[8px] justify-start gap-[9px] rounded-(--radius-control) border ${
                          store.selectedAgentId() === agent().id
                            ? "border-ring bg-surface"
                            : "border-transparent"
                        }`}
                        style={transitionStyle("background-color, border-color, opacity", "fast")}
                      >
                        <View
                          class={`w-[30px] h-[30px] shrink-0 items-center justify-center rounded-(--radius-control) border ${
                            store.selectedAgentId() === agent().id
                              ? "border-rule-soft bg-card"
                              : "border-transparent bg-surface"
                          }`}
                        >
                          <Glyph mark="✧" />
                        </View>
                        <View class="flex-1 min-w-0 flex-col gap-[2px]">
                          <Text
                            class="text-(--size-label) font-semibold text-ink"
                            style={{ numberOfLines: 1 }}
                          >
                            {agent().name}
                          </Text>
                          <Text
                            class="text-(--size-caption) text-muted-foreground"
                            style={{ numberOfLines: 1 }}
                          >
                            {agentSecondary(agent())}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-[6px] shrink-0">
                          <Badge
                            text={agentPermissionLabel(agent())}
                            tone={agent().permissionMode === "full_access" ? "danger" : "plain"}
                          />
                          <If when={store.selectedAgentId() === agent().id}>
                            <Dot tone="ok" />
                          </If>
                        </View>
                      </Press>
                    )}
                  </Each>
                  <If when={store.agents().length === 0}>
                    <View class="px-[8px] py-[10px]">
                      <Text class="text-(--size-label) text-ink">{t("composer.noAgent")}</Text>
                    </View>
                  </If>
                </Scroll>
                <If when={store.conversationId() !== null && props.onResetSession}>
                  <View class="border-t border-rule-soft mt-[4px] pt-[5px]">
                    <Press
                      testID="agent-reset-session"
                      label={t("composer.resetSession")}
                      onPress={() => {
                        agentOpen.set(false);
                        props.onResetSession?.();
                      }}
                      class="h-[30px] px-[8px] gap-[7px] justify-start rounded-(--radius-control) hover:bg-hover/50"
                    >
                      <Glyph mark="↻" />
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {t("composer.resetSession")}
                      </Text>
                    </Press>
                  </View>
                </If>
              </View>
            </Popover>
          </If>
          <Press
            onPress={park}
            label={t("composer.parkHint")}
            testID="composer-stash"
            class="h-[30px] px-[8px] rounded-(--radius-control) hover:bg-hover/60"
          >
            <Text class="text-(--size-label) text-muted-foreground">Park</Text>
          </Press>
          <If when={activeRun()}>
            <If when={canSend()}>
              <Press
                onPress={sendFromButton}
                label={t("composer.queueHint")}
                testID="queue-run"
                class="h-[30px] px-[10px] rounded-full border border-rule-soft gap-[5px]"
              >
                <Glyph mark="◷" />
                <Text class="text-(--size-label) text-ink">{t("composer.queue")}</Text>
              </Press>
            </If>
            <Press
              onPress={() => store.cancelRun()}
              label={t("composer.cancelRun")}
              testID="cancel-run"
              class="h-[30px] px-[10px] rounded-full border border-rule-soft"
            >
              <Dot tone="run" />
              <Text class="ml-[5px] text-(--size-label) text-ink">
                {activeRun()?.status === "cancelling" ? t("composer.cancelling") : t("common.stop")}
              </Text>
            </Press>
          </If>
          <If when={!activeRun()}>
            <Press
              onPress={sendFromButton}
              disabled={!canSend()}
              label={online() ? "发送" : "发送（离线时 Park）"}
              testID="send"
              class="w-[32px] h-[32px] rounded-full bg-ink"
            >
              <Text class="text-(--size-body) text-background font-medium">↑</Text>
            </Press>
          </If>
        </View>
        <If
          when={
            store.showComposerContext() ||
            !store.conversation() ||
            store.currentMessages().length === 0
          }
        >
          <View testID="composer-info" class="flex-row items-center gap-[8px] min-w-0 pt-[2px]">
          <ProjectChip store={store} />
          <Text
            testID="composer-branch"
            class="flex-1 shrink min-w-0 text-(--size-caption) text-subtle"
            style={{ numberOfLines: 1 }}
          >
            {branchLabel(store)}
          </Text>
          <If when={contextLabel(store)}>
            {/* Mount a new endpoint even if the previous conversation already had a count. */}
            <If when={forkSource()} else={<ContextCount store={store} />}>
              <ContextCount store={store} source={forkSource()} />
            </If>
          </If>
          </View>
        </If>
      </View>

    </View>
  );
}

function ContextCount(props: { store: FoveaStore; source?: string | null }) {
  return (
    <Text
      testID="composer-context"
      sharedBounds={props.source && !reduceMotion() ? `fork-context:${props.source}` : undefined}
      sharedTransition={branchTransition.enter}
      class="shrink text-(--size-caption) font-mono text-subtle"
      style={{ numberOfLines: 1 }}
    >
      {contextLabel(props.store) ?? ""}
    </Text>
  );
}

function PermissionBadge(props: { store: FoveaStore }) {
  const info = () => permissionInfo(props.store);
  const open = signal(false);
  const popover = popoverMotion();
  const current = () => props.store.effectivePermissionMode();
  const choose = (mode: "ask" | "full_access") => {
    void props.store.setPermissionMode(mode);
    open.set(false);
  };
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="top"
      align="start"
      offset={8}
      onPosition={popover.onPosition}
      onClose={popover.onClose}
      popupClass="w-[248px] rounded-(--radius-panel) border border-rule bg-popover p-[8px]"
      popupStyle={popover.popupStyle()}
      popupStartingStyle={popover.popupStartingStyle()}
      popupEndingStyle={popover.popupEndingStyle()}
      trigger={
        <Press
          testID="permission-badge"
          label={info().label}
          expanded={open()}
          class={`h-[26px] shrink-0 flex-row items-center rounded-(--radius-control) px-[6px] ${permissionBadgeClass(info().tone)}`}
        >
          <If when={info().tone === "danger"}>
            <Dot tone="error" />
          </If>
          <Text
            testID="permission-label"
            class={`text-(--size-caption) font-medium ${info().tone === "danger" ? "ml-[5px]" : ""}`}
            style={{ numberOfLines: 1 }}
          >
            {info().text}
          </Text>
        </Press>
      }
    >
      <View class="flex-col gap-[3px]">
        <Text class="px-[6px] pt-[2px] pb-[5px] text-(--size-caption) text-subtle">
          {t("composer.permissionTitle")}
        </Text>
        <Press
          testID="permission-mode-ask"
          label={t("a11y.askPermission")}
          onPress={() => choose("ask")}
          class={`min-h-[34px] px-[8px] justify-between gap-[8px] rounded-(--radius-control) border ${
            current() === "ask" ? "border-ring bg-surface" : "border-transparent"
          }`}
        >
          <Text class="text-(--size-label) text-ink">{t("composer.ask")}</Text>
          <If when={current() === "ask"}>
            <Dot tone="ok" />
          </If>
        </Press>
        <Press
          testID="permission-mode-full_access"
          label={t("a11y.fullAccessPermission")}
          onPress={() => choose("full_access")}
          class={`min-h-[34px] px-[8px] justify-between gap-[8px] rounded-(--radius-control) border ${
            current() === "full_access" ? "border-danger bg-danger-bg" : "border-transparent"
          }`}
        >
          <Text class="text-(--size-label) text-danger">{t("composer.fullAccess")}</Text>
          <If when={current() === "full_access"}>
            <Dot tone="error" />
          </If>
        </Press>
      </View>
    </Popover>
  );
}

function ModelChip(props: { store: FoveaStore }) {
  const store = props.store;
  const open = signal(false);
  const popover = popoverMotion();
  const discovered = () => store.agentModelConfig();
  const models = () => discovered()?.models ?? [];
  const noSelector = () => {
    const config = discovered();
    return !!config && config.models.length === 0;
  };
  const activeUnknown = () => {
    const config = discovered();
    if (!config || config.models.length === 0) return false;
    const active = store.effectiveModel();
    return !!active && !config.models.some((choice) => choice.value === active);
  };
  const activeLabel = () => {
    if (noSelector()) return t("composer.defaultModel");
    const active = store.effectiveModel();
    if (!active) return t("composer.defaultModel");
    const match = discovered()?.models.find((choice) => choice.value === active);
    return match && match.name !== match.value ? match.name : active;
  };
  const defaultDetail = () => {
    const current = discovered()?.current;
    return current ? t("composer.followAgentCurrent", { current }) : t("composer.followAgentDefault");
  };
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="top"
      align="start"
      offset={8}
      onPosition={popover.onPosition}
      onClose={popover.onClose}
      popupClass="w-[280px] rounded-(--radius-panel) border border-rule bg-popover p-[8px]"
      popupStyle={popover.popupStyle()}
      popupStartingStyle={popover.popupStartingStyle()}
      popupEndingStyle={popover.popupEndingStyle()}
      trigger={
        <Press
          testID="model-chip"
          label={t("a11y.chooseModel")}
          expanded={open()}
          class="h-[26px] max-w-[190px] shrink px-[8px] gap-[4px] rounded-full border border-rule-soft bg-surface/60 hover:border-ring"
        >
          <Text class="shrink min-w-0 text-(--size-caption) font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
            {activeLabel()}
          </Text>
          <Glyph mark="▾" />
        </Press>
      }
    >
      <View class="flex-col gap-[2px]">
        <Text class="px-[6px] pt-[2px] pb-[5px] text-(--size-caption) text-subtle">{t("composer.model")}</Text>
        <Press
          testID="model-option-default"
          label={t("a11y.followDefaultModel")}
          onPress={() => {
            void store.setModel(null);
            open.set(false);
          }}
          class={`min-h-[32px] px-[8px] justify-start rounded-(--radius-control) border ${
            store.conversation()?.model === undefined && store.draftModel() === null
              ? "border-ring bg-surface"
              : "border-transparent"
          }`}
        >
          <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {defaultDetail()}
          </Text>
        </Press>
        <Each of={models()} key={(choice) => choice.value}>
          {(choice) => (
            <Press
              testID={`model-option-${testIdPart(choice().value)}`}
              label={`选择模型 ${choice().value}`}
              onPress={() => {
                void store.setModel(choice().value);
                open.set(false);
              }}
              class={`min-h-[32px] px-[8px] justify-start gap-[8px] rounded-(--radius-control) border ${
                store.effectiveModel() === choice().value ? "border-ring bg-surface" : "border-transparent"
              }`}
            >
              <View class="flex-1 min-w-0 flex-col gap-[1px]">
                <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                  {choice().name}
                </Text>
                <If when={choice().name !== choice().value}>
                  <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                    {choice().value}
                  </Text>
                </If>
              </View>
              <If when={store.effectiveModel() === choice().value}>
                <Dot tone="ok" />
              </If>
            </Press>
          )}
        </Each>
      </View>
    </Popover>
  );
}

function ModeChip(props: { store: FoveaStore }) {
  const store = props.store;
  const modes = () => store.agentModesForAgent();
  const label = () => {
    const current = store.agentModeValue();
    return modes().find((mode) => mode.id === current)?.name ?? current ?? "";
  };
  const followLabel = () => {
    const config = store.agentModelConfig();
    const name =
      config?.modes.find((mode) => mode.id === config.mode)?.name ?? config?.mode ?? t("composer.modeUnset");
    return t("composer.followAgent", { name });
  };
  return (
    <MenuButton
      testID="mode-chip"
      accessibilityLabel={t("a11y.chooseMode")}
      items={[
        {
          id: "__follow__",
          label: followLabel(),
          checked: store.agentModeOverride() === null,
        },
        ...modes().map((mode) => ({
          id: mode.id,
          label: mode.name,
          checked: store.agentModeOverride() === mode.id,
        })),
      ]}
      onSelect={({ id }) => {
        if (id === "__follow__") {
          store.setAgentMode(null);
        } else if (modes().some((mode) => mode.id === id)) {
          store.setAgentMode(id);
        }
      }}
      class="h-[26px] max-w-[180px] shrink flex-row items-center gap-[4px] px-[4px] rounded-(--radius-control) hover:bg-hover/60"
      style={transitionStyle("background-color", "fast")}
    >
      <Text class="min-w-0 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
        Mode · {label()}
      </Text>
      <Glyph mark="▾" />
    </MenuButton>
  );
}

function ComposerConfigChips(props: { store: FoveaStore }) {
  const store = props.store;
  const options = () => store.configOptionsForAgent();
  const overrides = () => store.agentConfigOverrides();
  const label = (option: ReturnType<typeof options>[number]) => {
    const value = store.agentConfigValue(option);
    return option.values.find((choice) => choice.value === value)?.name ?? value;
  };
  return (
    <Each of={options()} key={(option) => option.id}>
      {(option) => (
        <MenuButton
          testID={`config-chip-${option().id}`}
          accessibilityLabel={`选择 ${option().name}`}
          items={[
            {
              id: "__default__",
              label: `默认 · ${
                option().values.find((choice) => choice.value === option().current)?.name ??
                option().current ??
                t("composer.modeUnset")
              }`,
              checked: overrides()[option().id] === undefined,
            },
            ...option().values.map((choice) => ({
              id: choice.value,
              label: choice.name,
              checked: overrides()[option().id] === choice.value,
            })),
          ]}
          onSelect={({ id }) => {
            if (id === "__default__") {
              store.setAgentConfig(option().id, null);
            } else if (option().values.some((choice) => choice.value === id)) {
              store.setAgentConfig(option().id, id);
            }
          }}
          class="h-[26px] max-w-[210px] shrink flex-row items-center gap-[4px] px-[8px] rounded-full border border-rule-soft bg-surface/60 hover:border-ring"
          style={transitionStyle("background-color", "fast")}
        >
          <Text
            class="min-w-0 text-(--size-caption) text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {option().name} · {label(option())}
          </Text>
          <Glyph mark="▾" />
        </MenuButton>
      )}
    </Each>
  );
}

function ProjectChip(props: { store: FoveaStore }) {
  const store = props.store;
  const open = signal(false);
  const popover = popoverMotion();
  const project = () => store.effectiveProject();
  const isolate = () => store.effectiveIsolate();
  const choose = (projectId: string | null) => {
    void store.setProject(projectId, false).then((ok) => {
      if (ok) open.set(false);
    });
  };
  const toggleWorktree = () => {
    const current = project();
    if (!current) return;
    void store.setProject(current.id, !isolate());
  };
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="top"
      align="start"
      offset={8}
      onPosition={popover.onPosition}
      onClose={popover.onClose}
      popupClass="w-[288px] rounded-(--radius-panel) border border-rule bg-popover p-[8px]"
      popupStyle={popover.popupStyle()}
      popupStartingStyle={popover.popupStartingStyle()}
      popupEndingStyle={popover.popupEndingStyle()}
      trigger={
        <Press
          testID="project-chip"
          label={t("composer.project")}
          expanded={open()}
          class="h-[24px] max-w-[160px] shrink px-[5px] rounded-(--radius-control) gap-[4px]"
        >
          <Text class="shrink min-w-0 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {project()?.name ?? t("composer.noProject")}
          </Text>
          <If when={isolate()}>
            <Text testID="project-worktree-badge" class="text-(--size-caption) font-mono text-warn">⑃</Text>
          </If>
          <Glyph mark="▾" />
        </Press>
      }
    >
      <View class="flex-col gap-[2px]">
        <Text class="px-[6px] pt-[2px] pb-[5px] text-(--size-caption) text-subtle">
          Project
        </Text>
        <Each of={store.projects()} key={(item) => item.id}>
          {(item) => (
            <Press
              testID={`project-option-${item().id}`}
              label={`选择项目 ${item().name}`}
              onPress={() => choose(item().id)}
              class={`min-h-[40px] px-[8px] py-[5px] justify-start gap-[8px] rounded-(--radius-control) border ${
                project()?.id === item().id ? "border-ring bg-surface" : "border-transparent"
              }`}
            >
              <View class="flex-col flex-1 min-w-0 gap-[1px]">
                <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                  {item().name}
                </Text>
                <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                  {item().path}
                </Text>
              </View>
              <If when={project()?.id === item().id}>
                <Dot tone="ok" />
              </If>
            </Press>
          )}
        </Each>
        <Press
          testID="project-option-none"
          label={t("a11y.noProject")}
          onPress={() => choose(null)}
          class={`min-h-[30px] px-[8px] justify-start rounded-(--radius-control) border ${
            !project() ? "border-ring bg-surface" : "border-transparent"
          }`}
        >
          <Text class="text-(--size-label) text-muted-foreground">{t("composer.noProject")}</Text>
        </Press>
        <If when={project()}>
          <Hairline />
          <Press
            testID="worktree-toggle"
            label={t("worktree.title")}
            onPress={toggleWorktree}
            class="min-h-[48px] px-[8px] py-[6px] justify-start gap-[8px] rounded-(--radius-control) border border-transparent"
          >
            <View
              class={`w-[16px] h-[16px] shrink-0 rounded-[4px] border items-center justify-center ${
                isolate() ? "border-ink bg-ink" : "border-rule bg-background"
              }`}
            >
              <If when={isolate()}>
                <Text class="text-(--size-caption) text-background">✓</Text>
              </If>
            </View>
            <View class="flex-col flex-1 min-w-0 gap-[1px]">
              <Text class="text-(--size-label) text-ink">Worktree</Text>
              <If when={store.conversation()?.worktreeBranch}>
                <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                  {store.conversation()?.worktreeBranch ?? ""}
                </Text>
              </If>
            </View>
          </Press>
        </If>
      </View>
    </Popover>
  );
}

function PermissionCard(props: {
  store: FoveaStore;
  prompt: () => PermissionPrompt;
  cancelling: () => boolean;
}) {
  const busy = () => props.prompt().busy;
  const disabled = () => busy() || props.cancelling();
  const pendingName = () => {
    const prompt = props.prompt();
    if (prompt.pendingOptionId === null) return t("common.stop");
    return (
      prompt.options.find((option) => option.optionId === prompt.pendingOptionId)?.name ??
      prompt.pendingOptionId
    );
  };
  const details = () => props.prompt().details ?? "";
  const diffs = () => props.prompt().diffs ?? [];
  const locations = () => props.prompt().locations ?? [];
  const hasEvidence = () =>
    details().trim().length > 0 || diffs().length > 0 || locations().length > 0;
  return (
    <View
      testID={`permission-${testIdPart(props.prompt().requestId)}`}
      class="rounded-(--radius-panel) border border-rule bg-card px-[12px] py-[10px] gap-[7px]"
    >
      <View class="flex-row items-center gap-[7px]">
        <Dot tone={props.cancelling() ? "idle" : "run"} />
        <Text class="text-(--size-caption) font-mono text-subtle">{t("composer.permissionRequest")}</Text>
        <Text
          class="flex-1 shrink min-w-0 text-(--size-label) font-medium text-ink"
          style={{ numberOfLines: 1 }}
        >
          {props.prompt().title}
        </Text>
        <If when={props.prompt().kind}>
          <Badge text={props.prompt().kind ?? ""} />
        </If>
      </View>
      <If when={hasEvidence()}>
        <View
          testID={`permission-evidence-${testIdPart(props.prompt().requestId)}`}
          class="flex-col gap-[6px] rounded-(--radius-control) border border-rule-soft bg-surface p-[7px]"
        >
          <If when={locations().length > 0}>
            <View class="flex-col gap-[1px]">
              <Each of={locations()} key={(location) => `${location.path}:${location.line ?? 0}`}>
                {(location) => (
                  <Text
                    class="text-(--size-caption) font-mono text-muted-foreground"
                    style={{ numberOfLines: 1 }}
                  >
                    {location().path}
                    {location().line !== undefined ? `:${location().line}` : ""}
                  </Text>
                )}
              </Each>
            </View>
          </If>
          <If when={details().trim().length > 0}>
            <Scroll class="max-h-[120px]" contentClass="pr-[4px]">
              <View selectable>
                <Text class="font-mono text-(--size-caption) leading-[1.55] text-ink">
                  {details()}
                </Text>
              </View>
            </Scroll>
          </If>
          <Each of={diffs()} key={(diff) => diff.path}>
            {(diff, index) => (
              <View
                testID={`permission-diff-${testIdPart(props.prompt().requestId)}-${index()}`}
                class="flex-col gap-[3px] rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden"
              >
                <Text
                  class="px-[7px] py-[4px] border-b border-rule-soft text-(--size-caption) font-mono text-subtle"
                  style={{ numberOfLines: 1 }}
                >
                  {diff().path}
                </Text>
                <Scroll class="max-h-[220px]" contentClass="p-[4px]">
                  <DiffView patch={diff().patch} layout="unified" fontSize={11} lineHeight={17} />
                </Scroll>
              </View>
            )}
          </Each>
        </View>
      </If>
      <View class="flex-col gap-[5px]">
        <Each of={props.prompt().options} key={(option) => option.optionId}>
          {(option, index) => (
            <Press
              testID={`permission-option-${testIdPart(props.prompt().requestId)}-${index()}`}
              label={`权限选项：${option().name}`}
              disabled={disabled()}
              onPress={() => {
                props.store.decidePermission(props.prompt().requestId, option().optionId);
              }}
              class={`h-[32px] px-[10px] justify-start gap-[8px] ${permissionOptionClass(option().kind)}`}
            >
              <Text class={`text-(--size-label) ${permissionOptionTextClass(option().kind)}`}>
                {option().name}
              </Text>
              <Text
                class={`ml-auto text-(--size-caption) font-mono ${permissionOptionKindClass(option().kind)}`}
                style={{ numberOfLines: 1 }}
              >
                {option().kind}
              </Text>
            </Press>
          )}
        </Each>
      </View>
      <View class="flex-row items-center gap-[8px]">
        <If when={props.prompt().error}>
          <Text
            class="flex-1 text-(--size-caption) text-danger"
            style={{ numberOfLines: 2 }}
          >
            {t("composer.permUndelivered", { error: props.prompt().error ?? "" })}
          </Text>
        </If>
        <If when={busy()}>
          <Text class="flex-1 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.cancelling() ? t("composer.permCancelWaiting") : t("composer.permPending", { name: pendingName() })}
          </Text>
        </If>
        <If when={!busy() && !props.cancelling() && !props.prompt().error}>
          <View class="flex-1" />
        </If>
        <Press
          testID={`permission-cancel-${testIdPart(props.prompt().requestId)}`}
          label={t("a11y.cancelPermission")}
          disabled={disabled()}
          onPress={() => {
            props.store.decidePermission(props.prompt().requestId, null);
          }}
          class="h-[26px] px-[7px]"
        >
          <Text class="text-(--size-caption) text-muted-foreground">{t("composer.cancelRequest")}</Text>
        </Press>
      </View>
    </View>
  );
}
