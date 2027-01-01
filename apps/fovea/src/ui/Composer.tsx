import { ProjectImport } from "./ProjectImport";
import { effect, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import { DiffView } from "nsh/base";
import { Badge, Chip, Glyph, IconButton, hint, Press } from "./atoms";
import { branchTransition, transitionStyle } from "./motion";
import { MenuRow } from "./controls";
import type { AgentInfo, PermissionPrompt } from "../model";
import type { FoveaStore } from "../store";
import { t } from "nsh/i18n";
import { DropdownMenu, DropdownMenuCheckboxItem, Input, Popover, Textarea } from "nsh-ui";
import type { TextareaRef } from "nsh-ui";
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
  tone: "quiet" | "danger" | "warn";
  label: string;
}
function permissionInfo(store: FoveaStore): PermissionBadgeInfo {
  if (store.connection() !== "online") {
    return {
      text: t("composer.offline"),
      tone: "quiet",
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
      tone: "quiet",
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
function placeholder(store: FoveaStore): string {
  const agent = store.agent();
  if (store.connection() === "online" && agent) return t("composer.prompt", { name: agent.name });
  return t("composer.thinkingPlaceholder");
}
function agentLabel(store: FoveaStore): string {
  const agent = store.agent();
  return agent ? agent.name : t("composer.noAgent");
}
function agentPermissionLabel(agent: AgentInfo): string {
  if (agent.permissionMode === "full_access") return t("composer.fullAccess");
  if (agent.permissionMode === "ask") return t("composer.ask");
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
    ? "text-primary-foreground font-medium"
    : "text-ink font-medium";
}
function permissionOptionKindClass(kind: string): string {
  return isAllowKind(kind)
    ? "text-primary-foreground opacity-70"
    : "text-subtle";
}


export function Composer(props: ComposerProps) {
  const store = props.store;
  effect(() => {
    const scope = store.terminalScopeKey();
    if (!scope || store.connection() !== "online") return;
    untracked(() => void store.loadWorkspaceContextOptions());
  });
  let inputRef: TextareaRef | null = null;
  let handledFocus = props.focusRequest();
  const agentOpen = signal(false);
  const agentQuery = signal("");
  const filteredAgents = () => {
    const query = agentQuery().trim().toLowerCase();
    if (!query) return store.agents();
    return store.agents().filter((agent) =>
      `${agent.name} ${agent.model ?? ""} ${agent.executable ?? ""}`.toLowerCase().includes(query),
    );
  };
  const closeAgentScope = () => {
    agentOpen.set(false);
    agentQuery.set("");
  };
  effect(() => {
    const request = props.focusRequest();
    if (request === handledFocus) return;
    handledFocus = request;
    inputRef?.focus();
  });
  const online = () => store.connection() === "online";
  effect(() => {
    const agent = store.agent();
    if (!online() || agent?.adapter !== "opencode") return;
    if (!store.agentIntegrations()[agent.id]) void store.loadAgentIntegrations(agent.id);
  });
  const activeRuns = () => store.runsFor();
  const activeRun = () => activeRuns()[0] ?? null;
  const permissions = () =>
    activeRuns().flatMap((run) =>
      run.permissions.map((prompt) => ({ run, prompt })),
    );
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
    inputRef?.blur();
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
    return [...starts, ...rest];
  };
  const useCommand = (name: string) => {
    const key = store.draftKey();
    if (!key) return;
    store.setDraft(key, `/${name} `);
    inputRef?.focus();
  };
  return (
    <View class="w-full flex-col gap-2">
      <If when={store.notice()}>
        <Press
          testID="composer-notice"
          onPress={() => store.dismissNotice()}
          label={t("composer.dismissHint")}
          class="w-full justify-start gap-2 rounded-(--radius-control) bg-surface px-2.5 py-2"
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
        <View testID="permission-requests" class="flex-col gap-1.5">
          <Each of={permissions()} key={(entry) => `${entry.run.id}:${entry.prompt.requestId}`}>
            {(entry) => (
              <PermissionCard
                store={store}
                prompt={() => entry().prompt}
                runId={() => entry().run.id}
                agentName={() => entry().run.agentName}
                cancelling={() => entry().run.status === "cancelling"}
              />
            )}
          </Each>
        </View>
      </If>

      <If when={queued().length > 0}>
        <View testID="queued-prompts" class="flex-col gap-1">
          <Each of={queued()} key={(item) => item.id}>
            {(item) => (
              <View
                testID={`queued-${item().id}`}
                class="flex-row items-center gap-2 rounded-(--radius-inner) bg-surface px-2.5 py-2"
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
                    variant="ghost"
                    size="xs"
                    onPress={() => void store.sendQueued(item().id)}
                  >
                    <Text class="text-(--size-caption) text-ink">{t("common.send")}</Text>
                  </Press>
                </If>
                <IconButton
                  small
                  testID={`queued-remove-${item().id}`}
                  mark="×"
                  label={t("composer.removeQueued")}
                  onPress={() => store.removeQueued(item().id)}
                />
              </View>
            )}
          </Each>
        </View>
      </If>

      <View
        class="rounded-(--radius-composer) border border-rule bg-card px-3 pt-3 pb-2.5 gap-2.5 focus-within:border-ring shadow-sm"
        style={transitionStyle("border-color, background-color", "normal")}
      >
        <Textarea
          testID="composer"
          variant="unstyled"
          accessibilityLabel={t("composer.messageInput")}
          ref={(node) => {
            inputRef = node;
          }}
          value={store.draft()}
          onChange={(event) => {
            const key = store.draftKey();
            if (key) store.setDraft(key, event.value);
          }}
          onSubmit={(event) => submitText(event.value)}
          submitBehavior="submit"
          placeholder={placeholder(store)}
          class="w-full min-h-11 max-h-44 px-1.5 bg-card text-(--size-reading) leading-[1.6] text-ink placeholder:text-subtle caret-ink"
        />
        <If when={slashPrefix() !== null && slashMatches().length > 0}>
          <Scroll class="max-h-56" contentClass="flex-col gap-0.5 rounded-(--radius-inner) border border-rule-soft bg-surface p-1">
            <View testID="slash-commands" class="flex-col gap-px">
              <Each of={slashMatches()} key={(command) => command.name}>
                {(command) => (
                  <MenuRow
                    testID={`slash-command-${command().name}`}
                    label={t("composer.useCommand", { name: command().name })}
                    onPress={() => useCommand(command().name)}
                    class="min-h-8 py-1"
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
                    <If when={command().inputHint}>
                      <Text class="shrink-0 text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                        {command().inputHint}
                      </Text>
                    </If>
                  </MenuRow>
                )}
              </Each>
            </View>
          </Scroll>
        </If>
        <View class="flex-row items-center flex-wrap gap-1 min-h-8">
          <If when={online()}>
            <Popover
              open={agentOpen()}
              onOpenChange={(event) => {
                agentOpen.set(event.open);
                if (!event.open) agentQuery.set("");
              }}
              placement="top"
              align="start"
              class="w-[344px] max-w-full p-3"
              trigger={
                <Chip
                  label={t("composer.chooseAgent")}
                  testID="agent-chip"
                  tone="surface"
                  expanded={agentOpen()}
                  class="max-w-[160px]"
                >
                  <Text
                    class="shrink min-w-0 text-(--size-label) font-medium text-ink"
                    style={{ numberOfLines: 1 }}
                  >
                    {agentLabel(store)}
                  </Text>
                  <Glyph mark="▾" class="text-muted-foreground" />
                </Chip>
              }
            >
              <View class="flex-col gap-2">
                <View class="flex-row items-center gap-2.5 px-0.5">
                  <View class="flex-1 min-w-0 flex-col gap-px">
                    <Text class="text-(--size-label) font-semibold text-ink">{t("composer.scope")}</Text>
                    <Text class="text-(--size-caption) text-subtle">
                      {t("composer.agentCount", { count: store.agents().length })}
                    </Text>
                  </View>
                  <IconButton
                    small
                    mark="×"
                    label={t("composer.closeAgentScope")}
                    onPress={closeAgentScope}
                  />
                </View>
                <Input
                  autoFocus
                  testID="agent-search"
                  accessibilityLabel={t("composer.searchAgents")}
                  value={agentQuery()}
                  onChange={(event) => agentQuery.set(event.value)}
                  placeholder={t("composer.searchAgents")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  size="sm"
                  class="w-full"
                />
                <Scroll class="max-h-80" contentClass="flex-col gap-1">
                  <Each of={filteredAgents()} key={(agent) => agent.id}>
                    {(agent) => (
                      <MenuRow
                        testID={`agent-option-${agent().id}`}
                        label={agent().name}
                        selected={store.selectedAgentId() === agent().id}
                        onPress={() => {
                          store.selectAgent(agent().id);
                          closeAgentScope();
                        }}
                        class="min-h-12 gap-2 py-2"
                      >
                        <View class="flex-1 min-w-0 flex-col gap-0.5">
                          <Text
                            class="text-(--size-label) font-semibold text-ink"
                            style={{ numberOfLines: 1 }}
                          >
                            {agent().name}
                          </Text>
                          <If when={agent().model}>
                            <Text
                              class="text-(--size-caption) text-muted-foreground"
                              style={{ numberOfLines: 1 }}
                            >
                              {agent().model}
                            </Text>
                          </If>
                          <If
                            when={
                              store.commandsForAgent(agent().id).length > 0 ||
                              store.agentModesForAgent(agent().id).length > 0
                            }
                          >
                            <Text
                              testID={`agent-option-capabilities-${agent().id}`}
                              class="text-(--size-caption) text-subtle"
                              style={{ numberOfLines: 1 }}
                            >
                              {t("composer.agentCapabilities", {
                                commands: store.commandsForAgent(agent().id).length,
                                modes: store.agentModesForAgent(agent().id).length,
                              })}
                            </Text>
                          </If>
                        </View>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                          <Badge
                            text={agentPermissionLabel(agent())}
                            tone={agent().permissionMode === "full_access" ? "danger" : "plain"}
                          />
                        </View>
                      </MenuRow>
                    )}
                  </Each>
                  <If when={filteredAgents().length === 0}>
                    <View class="px-2 py-3 items-center">
                      <Text class="text-(--size-label) text-muted-foreground">
                        {agentQuery().trim() ? t("composer.noMatchingAgents") : t("composer.noAgent")}
                      </Text>
                    </View>
                  </If>
                </Scroll>
                <If when={store.conversationId() !== null && props.onResetSession}>
                  <View class="border-t border-rule-soft pt-1.5">
                    <Press
                      row
                      testID="agent-reset-session"
                      label={t("composer.resetSession")}
                      variant="ghost"
                      size="sm"
                      onPress={() => {
                        closeAgentScope();
                        props.onResetSession?.();
                      }}
                      class="w-full justify-start gap-2"
                    >
                      <Glyph mark="reset" />
                      <Text class="text-(--size-label) text-muted-foreground">
                        {t("composer.resetSession")}
                      </Text>
                    </Press>
                  </View>
                </If>
              </View>
            </Popover>
          </If>
          <If when={online() && store.agent()}>
            <ModelChip store={store} />
            <If when={store.agentModesForAgent().length > 0}>
              <ModeChip store={store} />
            </If>
            <ComposerConfigChips store={store} />
          </If>
          <View class="ml-auto flex-row items-center gap-1 shrink-0">
            <IconButton testID="composer-stash" mark="bookmark" label={t("composer.parkHint")} onPress={park} />
            <If when={activeRun()}>
              <If when={canSend()}>
                <Press
                  onPress={sendFromButton}
                  label={t("composer.queueHint")}
                  testID="queue-run"
                  variant="outline"
                  size="sm"
                  class="gap-1.5"
                >
                  <Glyph mark="◷" />
                  <Text class="text-(--size-label) text-ink">{t("composer.queue")}</Text>
                </Press>
              </If>
              <Press
                onPress={() => store.cancelRun(activeRun()?.id)}
                label={t("composer.cancelRun")}
                testID="cancel-run"
                variant="outline"
                size="sm"
                class="gap-1.5"
              >
                <Text class="text-(--size-label) text-ink">
                  {activeRun()?.status === "cancelling" ? t("composer.cancelling") : t("common.stop")}
                </Text>
              </Press>
            </If>
            <If when={!activeRun()}>
              <Press
                onPress={sendFromButton}
                disabled={!canSend()}
                label={online() ? t("common.send") : t("composer.saveOffline")}
                variant={canSend() ? "primary" : "secondary"}
                testID="send"
                class="w-8 h-8 p-0 rounded-full shrink-0"
              >
                <Glyph
                  mark="↑"
                  class={canSend() ? "text-primary-foreground" : "text-subtle"}
                  style={{ width: 18, height: 18 }}
                />
              </Press>
            </If>
          </View>
        </View>
      </View>
      <View class="flex-row items-center gap-2 px-1 flex-wrap">
        <PermissionBadge store={store} />
        <If
          when={
            store.showComposerContext() ||
            !store.conversation() ||
            store.currentMessages().length === 0
          }
        >
          <View testID="composer-info" class="flex-1 min-w-[180px] flex-row items-center gap-2">
            <If when={online()}><ComposerContext store={store} /></If>
            <If when={!store.conversation()}>
              <Text testID="composer-draft-context" class="shrink min-w-0 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                {branchLabel(store)}
              </Text>
            </If>
            <View class="flex-1 min-w-0" />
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
      sharedResize="clip"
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
      class="w-[248px] p-2"
      trigger={
        <Chip
          testID="permission-badge"
          label={info().label}
          tone={info().tone}
          expanded={open()}
        >
          <Glyph mark="shield" class={info().tone === "danger" ? "text-danger" : "text-subtle"} />
          <Text
            testID="permission-label"
            class={`text-(--size-label) font-medium ${
              info().tone === "danger" ? "text-danger" : info().tone === "warn" ? "text-warn" : "text-muted-foreground"
            }`}
            style={{ numberOfLines: 1 }}
          >
            {info().text}
          </Text>
        </Chip>
      }
    >
      <View class="flex-col gap-0.5">
        <Text class="px-2 pt-1 pb-1 text-(--size-caption) font-medium text-subtle">
          {t("composer.permissionTitle")}
        </Text>
        <MenuRow
          testID="permission-mode-ask"
          label={t("a11y.askPermission")}
          selected={current() === "ask"}
          onPress={() => choose("ask")}
        >
          <Text class="text-(--size-label) text-ink">{t("composer.ask")}</Text>
        </MenuRow>
        <MenuRow
          testID="permission-mode-full_access"
          label={t("a11y.fullAccessPermission")}
          selected={current() === "full_access"}
          onPress={() => choose("full_access")}
        >
          <Text class="text-(--size-label) text-danger">{t("composer.fullAccess")}</Text>
        </MenuRow>
      </View>
    </Popover>
  );
}

function ModelChip(props: { store: FoveaStore }) {
  const store = props.store;
  const open = signal(false);
  const discovered = () => store.agentModelConfig();
  const models = () => discovered()?.models ?? [];
  const noSelector = () => {
    const config = discovered();
    return !!config && config.models.length === 0;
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
      class="w-[280px] p-2"
      trigger={
        <Chip
          testID="model-chip"
          label={t("a11y.chooseModel")}
          expanded={open()}
          class="max-w-[190px]"
        >
          <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {activeLabel()}
          </Text>
          <Glyph mark="▾" class="text-subtle" />
        </Chip>
      }
    >
      <View class="flex-col gap-0.5">
        <Text class="px-2 pt-1 pb-1 text-(--size-caption) font-medium text-subtle">{t("composer.model")}</Text>
        <MenuRow
          testID="model-option-default"
          label={t("a11y.followDefaultModel")}
          selected={store.conversation() ? !store.conversation()?.model : store.draftModel() === null}
          onPress={() => {
            void store.setModel(null);
            open.set(false);
          }}
        >
          <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {defaultDetail()}
          </Text>
        </MenuRow>
        <Each of={models()} key={(choice) => choice.value}>
          {(choice) => (
            <MenuRow
              testID={`model-option-${testIdPart(choice().value)}`}
              label={`${t("a11y.chooseModel")} · ${choice().value}`}
              selected={(store.conversation() ? store.conversation()?.model : store.draftModel()) === choice().value}
              onPress={() => {
                void store.setModel(choice().value);
                open.set(false);
              }}
            >
              <View class="flex-1 min-w-0 flex-col gap-px">
                <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                  {choice().name}
                </Text>
                <If when={choice().name !== choice().value}>
                  <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                    {choice().value}
                  </Text>
                </If>
              </View>
            </MenuRow>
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
  const followName = () => {
    const config = store.agentModelConfig();
    if (!config) return null;
    return config.modes.find((mode) => mode.id === config.mode)?.name ?? config.mode;
  };
  const followLabel = () => {
    const name = followName();
    return name ? t("composer.followAgent", { name }) : null;
  };
  return (
    <DropdownMenu
      placement="top"
      align="start"
      trigger={
        <Chip
          testID="mode-chip"
          label={t("a11y.chooseMode")}
          class="max-w-[180px]"
        >
          <Text class="min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {t("composer.mode")} · {label()}
          </Text>
          <Glyph mark="▾" class="text-subtle" />
        </Chip>
      }
    >
      <If when={followLabel()}>
        <DropdownMenuCheckboxItem
          testID="mode-option-__follow__"
          checked={store.agentModeOverride() === null}
          onChange={() => store.setAgentMode(null)}
        >
          {followLabel() ?? ""}
        </DropdownMenuCheckboxItem>
      </If>
      <Each of={modes()} key={(mode) => mode.id}>
        {(mode) => (
          <DropdownMenuCheckboxItem
            testID={`mode-option-${testIdPart(mode().id)}`}
            checked={store.agentModeOverride() === mode().id}
            onChange={() => store.setAgentMode(mode().id)}
          >
            {mode().name}
          </DropdownMenuCheckboxItem>
        )}
      </Each>
    </DropdownMenu>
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
        <DropdownMenu
          placement="top"
          align="start"
          trigger={
            <Chip
              testID={`config-chip-${option().id}`}
              label={option().name}
              class="max-w-[190px]"
            >
              <Text
                class="min-w-0 text-(--size-label) text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
                {option().name} · {label(option())}
              </Text>
              <Glyph mark="▾" class="text-subtle" />
            </Chip>
          }
        >
          <DropdownMenuCheckboxItem
            testID={`config-option-${testIdPart(option().id)}-__default__`}
            checked={overrides()[option().id] === undefined}
            onChange={() => store.setAgentConfig(option().id, null)}
          >
            {`${t("appearance.style.default")} · ${
              option().values.find((choice) => choice.value === option().current)?.name ??
              option().current ??
              t("composer.modeUnset")
            }`}
          </DropdownMenuCheckboxItem>
          <Each of={option().values} key={(choice) => choice.value}>
            {(choice) => (
              <DropdownMenuCheckboxItem
                testID={`config-option-${testIdPart(option().id)}-${testIdPart(choice().value)}`}
                checked={overrides()[option().id] === choice().value}
                onChange={() => store.setAgentConfig(option().id, choice().value)}
              >
                {choice().name}
              </DropdownMenuCheckboxItem>
            )}
          </Each>
        </DropdownMenu>
      )}
    </Each>
  );
}

function ComposerContext(props: { store: FoveaStore }) {
  const store = props.store;
  const projectOpen = signal(false);
  const branchOpen = signal(false);
  const worktreeOpen = signal(false);
  const busy = signal(false);
  const project = () => store.effectiveProject();
  const worktree = () => store.effectiveWorktree();
  const pendingIsolate = () =>
    store.conversationId() === null && store.draftIsolateWorktree();
  const branches = () => store.workbench.gitBranches();
  const worktrees = () => store.workbench.gitWorktrees();
  const currentBranch = () => {
    const status = store.workbench.gitStatus();
    const current = branches().find((item) => item.current)?.name;
    return status?.branch ?? current ?? worktree()?.branch ?? "";
  };
  const worktreeLabel = () => {
    const current = worktree();
    if (current) {
      return current.path.split(/[\\/]/).filter(Boolean).pop() ?? current.path;
    }
    return pendingIsolate() ? t("composer.newWorktree") : t("composer.mainCheckout");
  };
  const activeRun = () =>
    Object.values(store.runs()).some((run) => run.homeId === store.homeId());
  const editorDirty = () => store.workbench.workspaceDirty();
  const treeDirty = () => (store.workbench.gitStatus()?.files.length ?? 0) > 0;
  const blocked = () => busy() || activeRun() || store.connection() !== "online";
  const branchBlocked = () => blocked() || editorDirty() || treeDirty();
  const refresh = () => void store.loadWorkspaceContextOptions();
  const references = () => store.effectiveReferences();
  const isReference = (projectId: string) => references().some((item) => item.projectId === projectId);
  const toggleReference = async (projectId: string) => {
    if (blocked()) return;
    const current = references();
    const next = current.some((item) => item.projectId === projectId)
      ? current.filter((item) => item.projectId !== projectId)
      : [...current, { projectId, access: "read_only" as const }];
    busy.set(true);
    await store.setReferenceProjects(next);
    busy.set(false);
  };
  const toggleReferenceAccess = async (projectId: string) => {
    if (blocked()) return;
    const next = references().map((item) =>
      item.projectId === projectId
        ? { ...item, access: item.access === "writable" ? "read_only" as const : "writable" as const }
        : item,
    );
    busy.set(true);
    await store.setReferenceProjects(next);
    busy.set(false);
  };
  const chooseProject = async (projectId: string | null) => {
    if (busy()) return;
    busy.set(true);
    const ok = await store.setProject(projectId, false);
    busy.set(false);
    if (ok) {
      refresh();
      projectOpen.set(false);
    }
  };
  const switchBranch = async (name: string) => {
    if (!name || name === currentBranch() || branchBlocked()) return;
    busy.set(true);
    const ok = await store.switchGitBranch(name);
    busy.set(false);
    if (ok) {
      branchOpen.set(false);
    }
  };
  const chooseMain = async () => {
    const current = project();
    if (!current || busy()) return;
    busy.set(true);
    const ok = await store.setProject(current.id, false);
    busy.set(false);
    if (ok) {
      await store.loadWorkspaceContextOptions();
      worktreeOpen.set(false);
    }
  };
  const chooseWorktree = async (path: string, branch: string) => {
    const current = project();
    if (!current || busy() || activeRun()) return;
    busy.set(true);
    const ok = await store.setProject(current.id, false, { path, branch });
    busy.set(false);
    if (ok) {
      await store.loadWorkspaceContextOptions();
      worktreeOpen.set(false);
    }
  };
  return (
    <>
      <Popover
        open={projectOpen()}
        onOpenChange={(event) => {
          projectOpen.set(event.open);
          if (event.open) refresh();
        }}
        placement="top"
        align="start"
        class="w-[300px] max-w-full p-2"
        trigger={
          <Chip testID="project-chip" label={t("composer.project")} expanded={projectOpen()} class="max-w-[160px] shrink">
            <Glyph mark="folder" class="text-muted-foreground" />
            <Text class="shrink min-w-0 text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
              {project()?.name ?? t("composer.noProject")}
            </Text>
            <Glyph mark="▾" class="text-subtle" />
          </Chip>
        }
      >
        <View class="flex-col gap-0.5">
          <Text class="px-1.5 pt-0.5 pb-1 text-(--size-caption) text-subtle">{t("composer.project")}</Text>
          <Scroll class="max-h-[220px]" contentClass="gap-0.5">
            <Each of={store.projects()} key={(item) => item.id}>
              {(item) => (
                <MenuRow testID={`project-option-${item().id}`}
                  label={`${t("composer.project")} · ${item().name}`}
                  selected={project()?.id === item().id} disabled={busy()}
                  onPress={() => void chooseProject(item().id)} class="min-h-10 py-1">
                  <View class="flex-col flex-1 min-w-0 gap-px">
                    <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{item().name}</Text>
                    <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>{item().path}</Text>
                  </View>
                </MenuRow>
              )}
            </Each>
            <MenuRow testID="project-option-none" label={t("a11y.noProject")} selected={!project()}
              disabled={busy()} onPress={() => void chooseProject(null)}>
              <Text class="text-(--size-label) text-muted-foreground">{t("composer.noProject")}</Text>
            </MenuRow>
          </Scroll>
          <ProjectImport store={store} onSelect={chooseProject} />
          <If when={project() && store.projects().some((item) => item.id !== project()?.id)}>
            <View class="border-t border-rule-soft mt-1 pt-1 gap-0.5">
              <Text class="px-1.5 pt-0.5 pb-1 text-(--size-caption) text-subtle">{t("composer.inContext")}</Text>
              <Each of={store.projects().filter((item) => item.id !== project()?.id)} key={(item) => item.id}>
                {(item) => (
                  <View class="flex-row items-center gap-0.5">
                    <MenuRow
                      testID={`reference-project-${item().id}`}
                      label={`${t("composer.inContext")} · ${item().name}`}
                      selected={isReference(item().id)}
                      disabled={blocked()}
                      onPress={() => void toggleReference(item().id)}
                      class="flex-1 min-w-0">
                      <Glyph mark={isReference(item().id) ? "check" : "＋"} class={isReference(item().id) ? "text-ink" : "text-subtle"} />
                      <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{item().name}</Text>
                    </MenuRow>
                    <If when={isReference(item().id)}>
                      <Press
                        testID={`reference-access-${item().id}`}
                        label={t("composer.referenceAccess")}
                        disabled={blocked()}
                        onPress={() => void toggleReferenceAccess(item().id)}
                        class="shrink-0 h-7 px-1.5 rounded-(--radius-control)">
                        <Text class="text-(--size-caption) text-muted-foreground">
                          {t(references().find((ref) => ref.projectId === item().id)?.access === "writable" ? "composer.writable" : "composer.readOnly")}
                        </Text>
                      </Press>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </Popover>
      <If when={references().length > 0}>
        <Text testID="context-references" class="shrink-0 text-(--size-caption) tabular-nums text-subtle">
          {`+${references().length}`}
        </Text>
      </If>
      <If when={project()}>
        <Popover
          open={branchOpen()}
          onOpenChange={(event) => {
            branchOpen.set(event.open);
            if (event.open) refresh();
          }}
          placement="top"
          align="start"
          class="w-[320px] max-w-full p-2"
          trigger={
            <Chip testID="branch-chip" label={t("composer.branchChip")} expanded={branchOpen()} class="max-w-[200px] shrink">
              <Glyph mark="⑂" class="text-muted-foreground" />
              <Text testID="context-branch" class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
                {currentBranch() || t("composer.noBranch")}
              </Text>
              <Glyph mark="▾" class="text-subtle" />
            </Chip>
          }
        >
          <View class="flex-col gap-0.5">
            <View class="flex-row items-center gap-1 px-1.5 pt-0.5 pb-1">
              <Text class="flex-1 text-(--size-caption) text-subtle">{t("composer.branches")}</Text>
            </View>
            <If when={branchBlocked()}>
              <Text class="px-1.5 pb-1 text-(--size-caption) text-subtle">
                {activeRun()
                  ? t("composer.runActive")
                  : editorDirty()
                    ? t("workspace.unsavedBlock")
                    : treeDirty()
                      ? t("composer.treeDirty")
                      : ""}
              </Text>
            </If>
            <If when={!branches().length}>
              <Text class="px-1.5 py-1.5 text-(--size-label) text-muted-foreground">{t("workspace.notGit")}</Text>
            </If>
            <Scroll class="max-h-[240px]" contentClass="gap-0.5">
              <Each of={branches()} key={(item) => item.name}>
                {(item) => (
                  <MenuRow testID={`context-branch-${testIdPart(item().name)}`}
                    label={item().name} selected={item().name === currentBranch()}
                    disabled={branchBlocked()}
                    onPress={() => void switchBranch(item().name)}>
                    <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{item().name}</Text>
                  </MenuRow>
                )}
              </Each>
            </Scroll>
            <If when={store.workbench.workspaceError()}>
              <Text class="px-1.5 py-1 text-(--size-caption) text-danger">{store.workbench.workspaceError() ?? ""}</Text>
            </If>
          </View>
        </Popover>
        <If when={worktree() !== null || pendingIsolate()}>
        <Popover
          open={worktreeOpen()}
          onOpenChange={(event) => {
            worktreeOpen.set(event.open);
            if (event.open) refresh();
          }}
          placement="top"
          align="start"
          class="w-[340px] max-w-full p-2"
          trigger={
            <Chip testID="worktree-chip" label={t("composer.worktreeChip")} expanded={worktreeOpen()} class="max-w-[210px] shrink">
              <Glyph testID="context-worktree-badge" mark="⑃" class="text-muted-foreground" />
              <Text testID="context-worktree" class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
                {worktreeLabel()}
              </Text>
              <Glyph mark="▾" class="text-subtle" />
            </Chip>
          }
        >
          <View class="flex-col gap-0.5">
            <Text class="px-1.5 pt-0.5 pb-1 text-(--size-caption) text-subtle">{t("composer.worktrees")}</Text>
            <Scroll class="max-h-[240px]" contentClass="gap-0.5">
              <MenuRow testID="context-worktree-main" label={t("composer.mainCheckout")}
                selected={!worktree() && !pendingIsolate()} disabled={busy()}
                onPress={() => void chooseMain()}>
                <View class="flex-col flex-1 min-w-0 gap-px">
                  <Text class="text-(--size-label) text-ink">{t("composer.mainCheckout")}</Text>
                  <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                    {project()?.path ?? ""}
                  </Text>
                </View>
              </MenuRow>
              <Each of={worktrees().filter((item) => !item.main)} key={(item) => item.path}>
                {(item) => (
                  <MenuRow testID={`context-worktree-${testIdPart(item().branch ?? "detached")}`}
                    label={item().branch ?? t("composer.detachedWorktree")}
                    selected={worktree()?.path === item().path}
                    disabled={busy() || activeRun() || !item().branch}
                    onPress={() => {
                      if (item().branch) void chooseWorktree(item().path, item().branch!);
                    }}>
                    <View class="flex-col flex-1 min-w-0 gap-px">
                      <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                        {item().branch ?? t("composer.detachedWorktree")}
                      </Text>
                      <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                        {item().path}
                      </Text>
                    </View>
                  </MenuRow>
                )}
              </Each>
            </Scroll>
            <If when={store.workbench.workspaceError()}>
              <Text class="px-1.5 py-1 text-(--size-caption) text-danger">{store.workbench.workspaceError() ?? ""}</Text>
            </If>
          </View>
        </Popover>
        </If>
      </If>
    </>
  );
}

export function PermissionCard(props: {
  store: FoveaStore;
  prompt: () => PermissionPrompt;
  runId: () => string;
  agentName?: () => string;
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
      class="rounded-(--radius-panel) border border-rule bg-card px-3 py-2.5 gap-2"
    >
      <View class="flex-row items-center gap-2">
        <Text class="text-(--size-caption) font-mono text-subtle">{t("composer.permissionRequest")}</Text>
        <Text
          class="flex-1 shrink min-w-0 text-(--size-label) font-medium text-ink"
          style={{ numberOfLines: 1 }}
        >
          {props.prompt().title}
        </Text>
        <If when={props.agentName}>
          <Text
            class="shrink text-(--size-caption) text-subtle"
            style={{ numberOfLines: 1 }}
          >
            {props.agentName?.() ?? ""}
          </Text>
        </If>
        <If when={props.prompt().kind}>
          <Badge text={props.prompt().kind ?? ""} />
        </If>
      </View>
      <If when={hasEvidence()}>
        <View
          testID={`permission-evidence-${testIdPart(props.prompt().requestId)}`}
          class="flex-col gap-1.5 rounded-(--radius-control) border border-rule-soft bg-surface p-2"
        >
          <If when={locations().length > 0}>
            <View class="flex-col gap-px">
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
            <Scroll class="max-h-[120px]" contentClass="pr-1">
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
                class="flex-col gap-1 rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden"
              >
                <Text
                  class="px-2 py-1 border-b border-rule-soft text-(--size-caption) font-mono text-subtle"
                  style={{ numberOfLines: 1 }}
                >
                  {diff().path}
                </Text>
                <Scroll class="max-h-[220px]" contentClass="p-1">
                  <DiffView patch={diff().patch} layout="unified" fontSize={12} lineHeight={18} />
                </Scroll>
              </View>
            )}
          </Each>
        </View>
      </If>
      <View class="flex-col gap-1">
        <Each of={props.prompt().options} key={(option) => option.optionId}>
          {(option, index) => (
            <Press
              testID={`permission-option-${testIdPart(props.prompt().requestId)}-${index()}`}
              label={`${t("composer.permissionTitle")} · ${option().name}`}
              disabled={disabled()}
              onPress={() => {
                props.store.decidePermission(
                  props.prompt().requestId,
                  option().optionId,
                  props.runId(),
                );
              }}
              class={`min-h-8 px-2.5 justify-start gap-2 rounded-(--radius-control) ${permissionOptionClass(option().kind)}`}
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
      <View class="flex-row items-center gap-2">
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
          variant="ghost"
          size="xs"
          disabled={disabled()}
          onPress={() => {
            props.store.decidePermission(props.prompt().requestId, null, props.runId());
          }}
        >
          <Text class="text-(--size-caption) text-muted-foreground">{t("composer.cancelRequest")}</Text>
        </Press>
      </View>
    </View>
  );
}
