import { ModelPicker } from "./ModelPicker";
import { ComposerContext } from "./ComposerContext";
import { windowSize, effect, keymap, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import { DiffView } from "nsh/base";
import { Badge, Chip, Glyph, IconButton, hint, Press } from "./atoms";
import { branchTransition, transitionStyle } from "./motion";
import { MenuRow } from "./controls";
import {
  activeMention,
  compactPath,
  fileUriToWorkspacePath,
  filterWorkspaceFiles,
  insertReference,
  pathBasename,
  pathDirectory,
  referenceToken,
  removeReference,
  uniqueReferencePaths,
} from "./composerReferences";
import type { PermissionPrompt } from "../model";
import type { AgentConfigOption } from "../store/types";
import type { FoveaStore } from "../store";
import { t } from "nsh/i18n";
import { isElevatedAgentMode, modeConfigOption, visibleModelOptions } from "../runtime/model-options";
import { Popover, Textarea } from "nsh-ui";
import type { InputPasteEvent, TextareaRef } from "nsh-ui";
export interface ComposerProps {
  store: FoveaStore;
  /** Opens the Park panel when the composer is empty (supplied by Shell). */
  onOpenPark: () => void;
  /** Incremented by Shell when a command asks to focus the composer. */
  focusRequest: () => number;
  /** Opens the confirmation for starting a fresh Agent session. */
  onResetSession?: () => void;
  onOpenSettings?: () => void;
}
interface PermissionBadgeInfo {
  text: string;
  tone: "quiet" | "danger" | "warn";
  label: string;
}
function placeholder(store: FoveaStore): string {
  const agent = store.agent();
  if (store.connection() === "online" && agent) return t("composer.prompt", { name: agent.name });
  return t("composer.thinkingPlaceholder");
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
    const workspaceId = store.workspaceId();
    const count = workspaceId ? store.messagesFor(workspaceId, conversation.id).length : 0;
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
  let lastDraftKey: string | null = null;
  const selection = signal<{ start: number; end: number } | null>(null);
  const composing = signal(false);
  const focused = signal(false);
  const mentionIndex = signal(0);
  const dismissedMention = signal<string | null>(null);
  const pasteError = signal<string | null>(null);
  const contextWidth = signal(0);
  effect(() => {
    const key = store.draftKey();
    if (key === lastDraftKey) return;
    lastDraftKey = key;
    const caret = untracked(() => store.draft().length);
    selection.set({ start: caret, end: caret });
    composing.set(false);
    mentionIndex.set(0);
    dismissedMention.set(null);
    pasteError.set(null);
  });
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
  const shortPane = () => windowSize().height < 430;
  const contextOpen = signal(false);
  const compactContext = () => contextWidth() === 0 || contextWidth() < 560;
  const showComposerInfo = () =>
    store.showComposerContext() ||
    !store.conversation() ||
    store.currentMessages().length === 0;
  const setDraftWithCaret = (next: string, caret: number) => {
    const key = store.draftKey();
    if (!key) return;
    const bounded = Math.max(0, Math.min(caret, next.length));
    store.setDraft(key, next);
    selection.set({ start: bounded, end: bounded });
    setTimeout(() => {
      inputRef?.setSelection(bounded, bounded);
    }, 0);
  };
  const updateDraftFromInput = (next: string) => {
    const previous = store.draft();
    const current = selection() ?? { start: previous.length, end: previous.length };
    const start = Math.max(0, Math.min(current.start, previous.length));
    const end = Math.max(start, Math.min(current.end, previous.length));
    const before = previous.slice(0, start);
    const after = previous.slice(end);
    let caret = next.length;
    if (next.startsWith(before) && next.endsWith(after)) {
      caret = start + (next.length - before.length - after.length);
    }
    const bounded = Math.max(0, Math.min(caret, next.length));
    const key = store.draftKey();
    if (key) store.setDraft(key, next);
    selection.set({ start: bounded, end: bounded });
    mentionIndex.set(0);
    dismissedMention.set(null);
  };
  const mention = () => {
    if (!online()) return null;
    const draft = store.draft();
    const current = selection();
    if (current && current.start !== current.end) return null;
    const caret = current?.end ?? draft.length;
    return activeMention(draft, Math.min(caret, draft.length));
  };
  const mentionKey = (active: ReturnType<typeof activeMention>) =>
    active ? `${active.start}:${active.end}:${active.query}` : "";
  const mentionOpen = () => {
    const active = mention();
    if (!active) return false;
    return dismissedMention() !== mentionKey(active);
  };
  const mentionFiles = () =>
    filterWorkspaceFiles(
      store.workbench.workspaceIndex()?.files ?? [],
      mention()?.query ?? "",
      8,
    );
  const selectedMentionIndex = () => {
    const count = mentionFiles().length;
    return count > 0 ? Math.min(mentionIndex(), count - 1) : 0;
  };
  const chooseMention = (path: string) => {
    const active = mention();
    if (!active || !path) return;
    const result = insertReference(
      store.draft(),
      active,
      path,
      selection()?.end ?? store.draft().length,
    );
    setDraftWithCaret(result.text, result.caret);
    dismissedMention.set(null);
    mentionIndex.set(0);
    inputRef?.focus();
  };
  const moveMention = (delta: number) => {
    const files = mentionFiles();
    if (files.length === 0) return;
    mentionIndex.set((selectedMentionIndex() + delta + files.length) % files.length);
  };
  const dismissMention = () => {
    const active = mention();
    if (active) dismissedMention.set(mentionKey(active));
  };
  const draftReferencePaths = () => uniqueReferencePaths(store.draft());
  const referencedPaths = () => {
    const index = store.workbench.workspaceIndex();
    if (!index) return [];
    const known = new Set(index.files.map((file) => file.path));
    return draftReferencePaths().filter((path) => known.has(path));
  };
  const removeReferenceChip = (path: string) => {
    const result = removeReference(store.draft(), path);
    setDraftWithCaret(result.text, result.caret);
    inputRef?.focus();
  };
  const handlePaste = (event: InputPasteEvent) => {
    pasteError.set(null);
    const root = store.effectiveWorktree()?.path ?? store.effectiveProject()?.path ?? null;
    const index = store.workbench.workspaceIndex();
    const known = index ? new Set(index.files.map((file) => file.path)) : null;
    const refs: string[] = [];
    let rejectedUris = 0;
    for (const uri of event.uris) {
      const relative = root ? fileUriToWorkspacePath(uri, root) : null;
      if (!relative || (known && !known.has(relative))) {
        rejectedUris += 1;
        continue;
      }
      if (!refs.includes(relative)) refs.push(relative);
    }
    let inserted = event.text;
    if (refs.length > 0) {
      if (inserted.length > 0 && !/\s$/.test(inserted)) inserted += " ";
      inserted += refs.map(referenceToken).join(" ");
      if (!/\s$/.test(inserted)) inserted += " ";
    }
    if (inserted) {
      if (inputRef) {
        inputRef.insertText(inserted);
      } else {
        const base = store.draft();
        const start = Math.max(0, Math.min(selection()?.start ?? base.length, base.length));
        const end = Math.max(start, Math.min(selection()?.end ?? start, base.length));
        const next = `${base.slice(0, start)}${inserted}${base.slice(end)}`;
        setDraftWithCaret(next, start + inserted.length);
      }
    }
    if (event.files.length > 0 || event.tooLarge.length > 0) {
      pasteError.set(t("composer.pasteFilesUnsupported"));
    } else if (rejectedUris > 0) {
      pasteError.set(t("composer.pasteOutsideWorkspace"));
    }
  };
  effect(() => {
    if (!mentionOpen()) return;
    if (!store.workbench.workspaceIndex()) {
      untracked(() => void store.workbench.loadWorkspaceIndex(false));
    }
  });
  effect(() => {
    if (!online()) return;
    if (draftReferencePaths().length > 0 && !store.workbench.workspaceIndex()) {
      untracked(() => void store.workbench.loadWorkspaceIndex(false));
    }
  });
  effect(() => {
    if (!mentionOpen() || !focused() || composing() || mentionFiles().length === 0) return;
    const dispose = [
      keymap.bind("up", () => moveMention(-1), { when: "always", overFocused: true }),
      keymap.bind("down", () => moveMention(1), { when: "always", overFocused: true }),
    ];
    return () => dispose.forEach((remove) => remove());
  });
  const submitText = (text: string) => {
    if (!text.trim()) return;
    void store.send(text);
  };
  const sendFromButton = () => {
    inputRef?.blur();
    setTimeout(() => {
      composing.set(false);
      submitText(store.draft());
    }, 0);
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
    setDraftWithCaret(`/${name} `, name.length + 2);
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
                <View class="flex-1 min-w-0 flex-col">
                  <Text class="text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>{item().text}</Text>
                  <If when={item().pausedReason === "horizon-wrap"}>
                    <Text class="text-(--size-caption) text-subtle">{t("attention.wrapReason")}</Text>
                  </If>
                </View>
                <If when={!activeRun() && item().paused}>
                  <Press
                    testID={`queued-send-${item().id}`}
                    label={t("attention.resume")}
                    variant="ghost"
                    size="xs"
                    onPress={() => void store.sendQueued(item().id)}
                  >
                    <Text class="text-(--size-caption) text-ink">{t("attention.resume")}</Text>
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
        testID="composer-shell"
        class="rounded-(--radius-composer) border border-rule bg-card focus-within:border-ring shadow-sm"
        style={transitionStyle("border-color, background-color", "normal")}
      >
        <View testID="composer-content" class={shortPane() ? "flex-col gap-1 px-2 py-1" : "flex-col gap-2 px-3 pt-3 pb-2.5"}>
          <If when={referencedPaths().length > 0}>
            <View testID="composer-references" class="flex-row flex-wrap items-center gap-1.5 min-w-0">
              <Each of={referencedPaths()} key={(path) => path}>
                {(path) => (
                  <View
                    testID={`file-reference-${path()}`}
                    class="min-w-0 max-w-full h-7 flex-row items-center gap-1 rounded-(--radius-control) border border-rule-soft bg-surface pl-1.5 pr-0.5"
                    tooltip={hint(path())}
                  >
                    <Glyph mark="file" class="text-muted-foreground" />
                    <Text
                      class="shrink min-w-0 max-w-[200px] text-(--size-caption) font-mono text-ink"
                      style={{ numberOfLines: 1 }}
                    >
                      {compactPath(path(), 26)}
                    </Text>
                    <IconButton
                      small
                      testID={`file-reference-remove-${path()}`}
                      mark="×"
                      label={t("composer.removeReference", { path: path() })}
                      onPress={() => removeReferenceChip(path())}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
          <Textarea
            testID="composer"
            variant="unstyled"
            accessibilityLabel={t("composer.messageInput")}
            ref={(node) => {
              inputRef = node;
            }}
            value={store.draft()}
            onChange={(event) => updateDraftFromInput(event.value)}
            onSubmit={(event) => {
              if (composing()) return;
              const file = mentionOpen() ? mentionFiles()[selectedMentionIndex()] : undefined;
              if (file) {
                chooseMention(file.path);
                return;
              }
              submitText(event.value);
            }}
            onSelectionChange={(event) => selection.set({ start: event.start, end: event.end })}
            onCompositionChange={(event) => composing.set(event.composing)}
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
            onKeyPress={(event) => {
              if (pasteError()) pasteError.set(null);
              if (event.key === "Escape" && mentionOpen() && !composing()) dismissMention();
            }}
            onPaste={handlePaste}
            pasteBehavior="report"
            submitBehavior="submit"
            placeholder={placeholder(store)}
            class="w-full min-h-11 max-h-44 px-1.5 bg-card text-(--size-reading) leading-[1.6] text-ink placeholder:text-subtle caret-ink"
          />
          <If when={mentionOpen()}>
            <View testID="file-mentions" class="flex-col gap-0.5">
              <If
                when={mentionFiles().length > 0}
                else={
                  <View class="rounded-(--radius-inner) border border-rule-soft bg-surface px-2.5 py-2">
                    <Text testID="file-mentions-empty" class="text-(--size-caption) text-muted-foreground">
                      {store.workbench.workspaceIndex()
                        ? t("composer.noMatchingFiles")
                        : store.workbench.workspaceError() ?? t("composer.loadingFiles")}
                    </Text>
                  </View>
                }
              >
                <Scroll
                  class="max-h-56"
                  contentClass="flex-col gap-0.5 rounded-(--radius-inner) border border-rule-soft bg-surface p-1"
                >
                  <View class="flex-col gap-px">
                    <Each of={mentionFiles()} key={(file) => file.path}>
                      {(file, index) => (
                        <MenuRow
                          testID={`file-mention-${file().path}`}
                          label={t("composer.referenceFile", { path: file().path })}
                          selected={selectedMentionIndex() === index()}
                          onPress={() => chooseMention(file().path)}
                          class="min-h-10 py-1"
                        >
                          <Glyph mark="file" class="text-muted-foreground" />
                          <View class="flex-1 min-w-0 flex-col gap-px">
                            <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                              {pathBasename(file().path)}
                            </Text>
                            <Text
                              class="text-(--size-caption) font-mono text-subtle"
                              style={{ numberOfLines: 1 }}
                              tooltip={hint(file().path)}
                            >
                              {compactPath(pathDirectory(file().path) || ".", 34)}
                            </Text>
                          </View>
                        </MenuRow>
                      )}
                    </Each>
                  </View>
                </Scroll>
              </If>
            </View>
          </If>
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
          <If when={pasteError()}>
            <Text
              testID="composer-paste-error"
              accessibilityLiveRegion="assertive"
              class="text-(--size-caption) leading-[1.5] text-danger"
            >
              {pasteError() ?? ""}
            </Text>
          </If>
        </View>
        <View
          testID="composer-agent-toolbar"
          class="flex-row items-center flex-wrap gap-1 min-h-10 border-t border-rule-soft px-3 py-1.5"
        >
          <If when={online()}>
            <ModelPicker store={store} onReset={props.onResetSession} onSettings={props.onOpenSettings} />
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
        <If when={shortPane()} else={
        <View
          testID="composer-context-bar"
          onLayout={({ bounds }) => contextWidth.set(bounds.size.width)}
          class={`${
            compactContext() ? "flex-col items-stretch gap-2" : "flex-row items-center gap-2"
          } min-h-10 border-t border-rule-soft px-3 py-2`}
        >
          <If
            when={compactContext()}
            else={
              <View testID="composer-context-wide" class="flex-row flex-wrap items-center gap-2 min-w-0 flex-1">
                <PermissionBadge store={store} />
                <SessionOptionControls store={store} />
                <If when={showComposerInfo()}>
                  <View testID="composer-info" class="flex-1 min-w-[180px] flex-row items-center gap-2">
                    <If when={online()}><ComposerContext store={store} /></If>
                    <If when={!store.conversation()}>
                      <Text testID="composer-draft-context" class="shrink min-w-0 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                        {branchLabel(store)}
                      </Text>
                    </If>
                    <View class="flex-1 min-w-0" />
                    <If when={contextLabel(store)}>
                      <If when={forkSource()} else={<ContextCount store={store} />}>
                        <ContextCount store={store} source={forkSource()} />
                      </If>
                    </If>
                  </View>
                </If>
              </View>
            }
          >
            <View testID="composer-context-compact" class="flex-col gap-2 min-w-0">
              <If when={showComposerInfo()}>
                <View testID="composer-info" class="flex-row flex-wrap items-center gap-1.5 min-w-0">
                  <If when={online()}><ComposerContext store={store} compact /></If>
                  <If when={!store.conversation()}>
                    <Text testID="composer-draft-context" class="shrink min-w-0 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                      {branchLabel(store)}
                    </Text>
                  </If>
                </View>
              </If>
              <View testID="composer-context-meta" class="flex-row items-center gap-2 min-w-0">
                <PermissionBadge store={store} />
                <SessionOptionControls store={store} />
                <View class="flex-1 min-w-0" />
                <If when={showComposerInfo() && contextLabel(store)}>
                  <If when={forkSource()} else={<ContextCount store={store} />}>
                    <ContextCount store={store} source={forkSource()} />
                  </If>
                </If>
              </View>
            </View>
          </If>
        </View>
        }>
          <View class="flex-row items-center gap-1 px-2 py-0.5">
            <PermissionBadge store={store} />
            <SessionOptionControls store={store} />
            <If when={online()}>
              <Popover open={contextOpen()} onOpenChange={({open}) => contextOpen.set(open)} placement="top" align="start"
                class="w-[300px] p-2" trigger={<Chip testID="short-context" label={t("composer.project")} expanded={contextOpen()}>
                  <Glyph mark="folder" /><Text class="text-(--size-caption) text-ink" style={{numberOfLines:1}}>{store.effectiveProject()?.name ?? t("composer.noProject")}</Text>
                </Chip>}>
                <ComposerContext store={store} compact />
              </Popover>
            </If>
            <View class="flex-1 min-w-0" />
            <If when={contextLabel(store)}><ContextCount store={store} /></If>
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

function SessionOptionControls(props: { store: FoveaStore }) {
  const options = () => visibleModelOptions(props.store.configOptionsForAgent());
  return (
    <Each of={options()} key={(option) => option.id}>
      {(option) => <SessionOptionControl store={props.store} option={option} />}
    </Each>
  );
}

function SessionOptionControl(props: { store: FoveaStore; option: () => AgentConfigOption }) {
  const store = props.store;
  const open = signal(false);
  const option = () => props.option();
  const currentValue = () => store.agentConfigValue(option());
  const currentName = () => option().values.find((item) => item.value === currentValue())?.name ?? currentValue();
  const part = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="top"
      align="start"
      class="w-[240px] max-w-full p-2"
      trigger={
        <Chip testID={`config-chip-${part(option().id)}`} label={option().name} expanded={open()}>
          <Text
            testID={`config-label-${part(option().id)}`}
            class="text-(--size-label) font-medium text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {option().name} · {currentName()}
          </Text>
        </Chip>
      }
    >
      <View class="flex-col gap-0.5">
        <Text class="px-2 pt-1 pb-1 text-(--size-caption) font-medium text-subtle">
          {option().name}
        </Text>
        <Each of={option().values} key={(item) => item.value}>
          {(item) => (
            <MenuRow
              testID={`picker-config-${part(option().id)}-${part(item().value)}`}
              label={item().name}
              selected={currentValue() === item().value}
              onPress={() => {
                store.setAgentConfig(option().id, item().value);
                open.set(false);
              }}
              class="min-h-9 py-1.5"
            >
              <Text class="text-(--size-label) text-ink">{item().name}</Text>
            </MenuRow>
          )}
        </Each>
      </View>
    </Popover>
  );
}

function PermissionBadge(props: { store: FoveaStore }) {
  const store = props.store;
  const open = signal(false);
  const modes = () => store.agentModesForAgent();
  const modeOption = () => modes().length === 0 ? modeConfigOption(store.configOptionsForAgent()) : null;
  const choices = () => modes().length > 0
    ? modes().map((mode) => ({ id: mode.id, name: mode.name, fromConfig: false }))
    : (modeOption()?.values ?? []).map((value) => ({ id: value.value, name: value.name, fromConfig: true }));
  const activeId = () => {
    if (modes().length > 0) return store.agentModeValue();
    const option = modeOption();
    return option ? store.agentConfigValue(option) : null;
  };
  const active = () => choices().find((choice) => choice.id === activeId()) ?? null;
  const info = (): PermissionBadgeInfo => {
    if (store.connection() !== "online") {
      return { text: t("composer.offline"), tone: "quiet", label: t("composer.offlineHint") };
    }
    if (!store.agent()) {
      return { text: t("composer.noAgent"), tone: "warn", label: t("composer.noAgentHint") };
    }
    const choice = active();
    if (!choice) {
      return { text: t("composer.permissionUndeclared"), tone: "warn", label: t("composer.undeclaredHint") };
    }
    return {
      text: choice.name,
      tone: isElevatedAgentMode(choice.id, choice.name) ? "danger" : "quiet",
      label: choice.name,
    };
  };
  const choose = (id: string, fromConfig: boolean) => {
    if (fromConfig) {
      const option = modeOption();
      if (option) store.setAgentConfig(option.id, id);
    } else {
      store.setAgentMode(id);
    }
    open.set(false);
  };
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => open.set(event.open)}
      placement="top"
      align="start"
      class="w-[300px] max-w-full p-2"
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
          {t("composer.accessModes")}
        </Text>
        <If when={choices().length > 0}>
          <Each of={choices()} key={(choice) => choice.id}>
            {(choice) => (
              <MenuRow
                testID={`mode-option-${testIdPart(choice().id)}`}
                label={choice().name}
                selected={activeId() === choice().id}
                onPress={() => choose(choice().id, choice().fromConfig)}
                class="min-h-9 py-1.5"
              >
                <Text class="text-(--size-label) text-ink">{choice().name}</Text>
              </MenuRow>
            )}
          </Each>
        </If>
        <If when={choices().length === 0}>
          <Text class="px-2 py-1.5 text-(--size-caption) leading-[1.4] text-muted-foreground">
            {t("composer.undeclaredHint")}
          </Text>
        </If>
      </View>
    </Popover>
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
