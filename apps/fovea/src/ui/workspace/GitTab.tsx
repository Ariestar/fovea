import { computed, Clipboard, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { DiffView } from "nsh/base";
import type { DiffAnnotation, DiffLineRange } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Glyph, hint, IconButton, Press } from "../atoms";
import { enterMotion, transitionStyle } from "../motion";
import {
  diffFingerprint,
  isReviewNoteStale,
  notesForScope,
  removeReviewNote,
  reviewNotes,
} from "../review";
import { ReviewFeedback } from "./ReviewFeedback";
import type { FoveaStore } from "../../store";
import { Input, Select, Tabs, TabsList, TabsTrigger, Textarea } from "nsh-ui";

/** Git status, staging, commit and diff review for the selected workspace. */
export function GitTab(props: { store: FoveaStore }) {
  const store = props.store;
  const status = () => store.workbench.gitStatus();
  const diff = () => store.workbench.gitDiff();
  const currentRevision = computed(() => {
    const current = diff();
    return current ? diffFingerprint(current) : null;
  });
  const branch = () => status()?.branch ?? "";
  const changeQuery = signal("");
  const changeSource = signal<"all" | "staged" | "unstaged">("all");
  const changes = computed(() => {
    const needle = changeQuery().trim().toLowerCase();
    return (status()?.files ?? []).filter((file) =>
      file.path.toLowerCase().includes(needle) &&
      (changeSource() === "all" || (changeSource() === "staged" ? file.staged : file.unstaged)),
    );
  });
  effect(() => {
    store.terminalScopeKey();
    changeQuery.set("");
    changeSource.set("all");
  });
  const stagedCount = () => (status()?.files ?? []).filter((change) => change.staged).length;
  const busy = signal<string | null>(null);
  const message = signal("");
  const committing = signal(false);
  const pushing = signal(false);
  type SyncAction = "fetch" | "pull" | "stash.save" | "stash.apply";
  const syncing = signal<SyncAction | null>(null);
  const confirmSync = signal<SyncAction | null>(null);
  effect(() => {
    store.terminalScopeKey();
    status()?.branch;
    confirmSync.set(null);
  });
  const sync = async (action: SyncAction) => {
    if (syncing()) return;
    if (action !== "fetch" && action !== confirmSync()) {
      confirmSync.set(action);
      return;
    }
    confirmSync.set(null);
    syncing.set(action);
    try { await store.workbench.syncGit(action); }
    finally { syncing.set(null); }
  };
  const switching = signal(false);
  const lineRange = signal<DiffLineRange | null>(null);
  const hunkBusy = signal(false);
  const revertArm = signal(false);
  const commitCompare = signal(false);
  const diffLayout = () => store.gitDiffLayout();
  const ignoreWhitespace = () => store.gitIgnoreWhitespace();
  const historyQuery = signal("");
  const prStatus = () => store.workbench.gitPrStatus();
  const prLoading = () => store.workbench.gitPrLoading();
  const prOpen = signal(false);
  const prTitle = signal("");
  const prBody = signal("");
  const prBase = signal("");
  const prDraft = signal(false);
  const prBusy = signal(false);
  const prError = signal<string | null>(null);
  const prKey = signal<string | null>(null);
  const branchFormOpen = signal(false);
  const branchName = signal("");
  const branchManageOpen = signal(false);
  const branchRename = signal("");
  const branchBusy = signal<string | null>(null);
  const deleteArm = signal<string | null>(null);
  const historyCommits = () => {
    const needle = historyQuery().trim().toLowerCase();
    if (!needle) return store.workbench.gitLog();
    return store.workbench.gitLog().filter((commit) =>
      `${commit.short} ${commit.subject} ${commit.author}`.toLowerCase().includes(needle),
    );
  };
  effect(() => {
    diff()?.path;
    lineRange.set(null);
    revertArm.set(false);
  });
  effect(() => {
    lineRange();
    revertArm.set(false);
  });
  effect(() => {
    status()?.branch;
    if (store.connection() === "online") untracked(() => void store.workbench.loadGitPrStatus());
  });

  const act = async (path: string, action: "stage" | "unstage") => {
    if (busy()) return;
    busy.set(path);
    if (action === "stage") await store.workbench.stageGitFile(path);
    else await store.workbench.unstageGitFile(path);
    busy.set(null);
  };
  const commit = async () => {
    const text = message().trim();
    if (!text || committing()) return;
    committing.set(true);
    const ok = await store.workbench.commitGit(text);
    committing.set(false);
    if (ok) message.set("");
  };
  const actAll = async (action: "stage" | "unstage") => {
    if (busy()) return;
    busy.set("*");
    if (action === "stage") await store.workbench.stageAllGit();
    else await store.workbench.unstageAllGit();
    busy.set(null);
  };
  const hasUnstaged = () =>
    (status()?.files ?? []).some((change) => change.unstaged);
  const push = async () => {
    if (pushing()) return;
    pushing.set(true);
    await store.workbench.pushGit();
    pushing.set(false);
  };
  const renameCurrentBranch = async () => {
    const from = branch();
    const next = branchRename().trim();
    if (!next || next === from || branchBusy()) return;
    branchBusy.set(from);
    const ok = await store.workbench.renameGitBranch(from, next);
    branchBusy.set(null);
    if (ok) {
      branchRename.set(next);
      deleteArm.set(null);
    }
  };
  const removeBranch = async (name: string) => {
    if (branchBusy()) return;
    if (deleteArm() !== name) {
      deleteArm.set(name);
      return;
    }
    branchBusy.set(name);
    const ok = await store.workbench.deleteGitBranch(name);
    branchBusy.set(null);
    if (ok) deleteArm.set(null);
  };
  const switchBranch = async (name: string) => {
    if (switching() || name === branch()) return;
    switching.set(true);
    await store.workbench.switchGitBranch(name);
    switching.set(false);
  };
  const applyHunk = async (action: "stage" | "revert") => {
    const range = lineRange();
    const path = diff()?.path;
    if (!range || !path || hunkBusy()) return;
    if (action === "revert" && !revertArm()) {
      revertArm.set(true);
      return;
    }
    hunkBusy.set(true);
    revertArm.set(false);
    const ok = await store.workbench.applyGitHunk(path, range.side, range.start, range.end, action);
    hunkBusy.set(false);
    if (ok) lineRange.set(null);
  };
  const annotations = (): DiffAnnotation[] => {
    const scope = store.terminalScopeKey();
    const path = diff()?.path;
    if (!scope || !path) return [];
    return notesForScope(scope, path)
      .filter((note) => !note.fileLevel && note.source !== "editor")
      .map((note) => ({ id: note.id, side: note.side, line: note.start }));
  };

  const wide = signal(false);
  const split = () => wide() && !!diff() && !!status()?.files.length;
  const patchHeight = computed(() => {
    const patch = diff()?.patch ?? "";
    let lines = 1;
    for (let i = 0; i < patch.length && lines < (wide() ? 32 : 20); i++) {
      if (patch[i] === "\n") lines++;
    }
    return Math.min(wide() ? 576 : 360, Math.max(108, (lines + 1) * 18));
  });
  const canCommit = () => !!message().trim() && !committing() && stagedCount() > 0;
  const motion = enterMotion("rise", "fast");
  return (
    <Scroll class="flex-1" contentClass="p-3" scrollbar style={motion.style}>
      <View class="flex-col gap-2" onLayout={({ bounds }) => wide.set(bounds.size.width >= 800)}>
        <View class="flex-row items-center gap-1.5">
          <Text class="flex-1 text-(--size-caption) font-medium text-muted-foreground">
            {t("workspace.stagedCount", { count: stagedCount() })}
          </Text>
          <Press
            testID="git-pr-toggle"
            label={t("workspace.createPr")}
            expanded={prOpen()}
            disclosure
            variant="outline"
            size="sm"
            onPress={() => {
              const next = !prOpen();
              prOpen.set(next);
              if (next) prKey.set(`fovea-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
            }}
          >
            <Text class="text-(--size-label) text-ink">PR</Text>
          </Press>
          <If
            when={
              (status()?.isGit ?? false) &&
              ((status()?.ahead ?? 0) > 0 || !(status()?.hasUpstream ?? true))
            }
          >
            <Press
              testID="git-push"
              label={t("workspace.push")}
              disabled={pushing()}
              variant="outline"
              size="sm"
              onPress={() => void push()}
            >
              <Text class="text-(--size-label) text-ink">
                {pushing() ? t("workspace.pushing") : t("workspace.pushShort")}
              </Text>
            </Press>
          </If>
          <IconButton
            small
            testID="git-refresh"
            mark="refresh"
            label={t("workspace.refreshGit")}
            onPress={() => void store.workbench.refreshWorkspace()}
          />
        </View>
        <If when={store.workbench.workspaceError()}>
          <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
            {store.workbench.workspaceError() ?? ""}
          </Text>
        </If>
        <If when={prOpen()}>
          <View testID="git-pr-form" class="flex-col gap-2 border-t border-rule-soft pt-3">
            <Text class="text-(--size-label) font-medium text-ink">{t("workspace.createPr")}</Text>
            <Input
              testID="git-pr-title"
              accessibilityLabel={t("workspace.prTitle")}
              value={prTitle()}
              onChange={(event) => prTitle.set(event.value)}
              placeholder={t("workspace.prTitle")}
              autoCapitalize="none"
              autoCorrect={false}
              size="sm"
              class="w-full"
            />
            <Textarea
              testID="git-pr-body"
              accessibilityLabel={t("workspace.prBody")}
              value={prBody()}
              onChange={(event) => prBody.set(event.value)}
              placeholder={t("workspace.prBody")}
              submitBehavior="newline"
              class="w-full max-h-[140px]"
            />
            <Input
              testID="git-pr-base"
              accessibilityLabel={t("workspace.prBase")}
              value={prBase()}
              onChange={(event) => prBase.set(event.value)}
              placeholder={t("workspace.prBase")}
              autoCapitalize="none"
              autoCorrect={false}
              size="sm"
              class="w-full"
            />
            <View class="flex-row items-center gap-1.5">
              <Press
                testID="git-pr-draft"
                label={t("workspace.prDraft")}
                selected={prDraft()}
                variant={prDraft() ? "secondary" : "outline"}
                size="xs"
                onPress={() => prDraft.set(!prDraft())}
              >
                <Text class="text-(--size-caption) text-ink">{t("workspace.prDraft")}</Text>
              </Press>
              <View class="flex-1" />
              <Press
                testID="git-pr-cancel"
                label={t("common.cancel")}
                variant="ghost"
                size="xs"
                onPress={() => { prOpen.set(false); prError.set(null); }}
              >
                <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
              </Press>
              <Press variant="primary"
                size="sm"
                testID="git-pr-submit"
                label={t("workspace.createPr")}
                disabled={!prTitle().trim() || prBusy()}
                onPress={() => {
                  if (prBusy() || !prTitle().trim()) return;
                  prBusy.set(true);
                  prError.set(null);
                  void store.workbench.createGitPr({
                    title: prTitle(),
                    body: prBody(),
                    base: prBase().trim() ? prBase() : null,
                    draft: prDraft(),
                    submissionKey: prKey(),
                  }).then((result) => {
                    prBusy.set(false);
                    if (result.error) {
                      prError.set(result.error);
                      return;
                    }
                    prOpen.set(false);
                    store.showNotice(result.url ? t("workspace.prCreated", { url: result.url }) : t("workspace.prCreatedNoUrl"));
                  });
                }}
              >
                <Text class="text-(--size-label) font-medium">
                  {prBusy() ? "…" : t("workspace.createPr")}
                </Text>
              </Press>
            </View>
            <If when={prError()}>
              <Text testID="git-pr-error" accessibilityLiveRegion="assertive" class="text-(--size-caption) text-danger">
                {prError() ?? ""}
              </Text>
            </If>
          </View>
        </If>
        <If
          when={status()}
          else={
            <Text class="text-(--size-caption) text-subtle">
              {store.agent() ? t("workspace.readingGit") : t("composer.noAgent")}
            </Text>
          }
        >
          <If
            when={status()?.isGit}
            else={<Text class="text-(--size-caption) text-subtle">{t("workspace.notGit")}</Text>}
          >
            <View class="flex-row items-center gap-2">
              <If
                when={store.workbench.gitBranches().length > 0}
                else={<Badge text={branch()} tone="ok" />}
              >
                <Select
                  triggerTestID="git-branch-menu"
                  accessibilityLabel={t("workspace.switchBranch")}
                  items={store.workbench.gitBranches().map((item) => ({
                    value: item.name,
                    title: item.name,
                  }))}
                  value={branch()}
                  size="sm"
                  searchable
                  searchPlaceholder={t("workspace.searchBranches")}
                  class="flex-1 min-w-0"
                  triggerClass="w-full min-w-0 bg-surface border border-rule-soft rounded-(--radius-control) h-7 px-2 font-mono"
                  valueClass="text-(--size-caption) font-mono text-ink"
                  onChange={({ value }) => {
                    if (value) void switchBranch(value);
                  }}
                  renderItem={(entry) => (
                    <Text
                      testID={`git-branch-option-${entry.value}`}
                      class="flex-1 min-w-0 text-(--size-caption) font-mono text-ink"
                      style={{ numberOfLines: 1 }}
                    >
                      {entry.title}
                    </Text>
                  )}
                />
              </If>
              <IconButton
                small
                testID="git-branch-new-toggle"
                mark="＋"
                label={t("workspace.newBranch")}
                expanded={branchFormOpen()}
                disclosure
                onPress={() => branchFormOpen.set(!branchFormOpen())}
              />
              <IconButton
                small
                testID="git-branch-manage-toggle"
                mark="pencil"
                label={t("workspace.manageBranches")}
                expanded={branchManageOpen()}
                disclosure
                onPress={() => {
                  branchRename.set(branch());
                  deleteArm.set(null);
                  const opening = !branchManageOpen();
                  branchManageOpen.set(opening);
                  if (opening) void store.workbench.loadGitWorktrees();
                }}
              />
              <If when={(status()?.ahead ?? 0) > 0 || (status()?.behind ?? 0) > 0}>
                <Text class="text-(--size-caption) font-mono text-subtle">
                  {[(status()?.ahead ?? 0) > 0 ? `↑${status()?.ahead}` : "", (status()?.behind ?? 0) > 0 ? `↓${status()?.behind}` : ""].filter(Boolean).join(" ")}
                </Text>
              </If>
            </View>

            <View class="flex-row flex-wrap items-center gap-1">
              <Each of={(["fetch", "pull", status()?.files.length ? "stash.save" : "stash.apply"] as const)} key={(action) => action}>
                {(action) => (
                  <Press testID={`git-sync-${action()}`} selected={confirmSync() === action()}
                    label={t(`sync.${action()}`)}
                    disabled={!!syncing() || pushing() || committing() || busy() !== null || (action() !== "fetch" && store.workbench.workspaceDirty()) || (action() === "pull" && (!status()?.hasUpstream || !!status()?.files.length))}
                    variant="ghost" size="sm"
                    onPress={() => void sync(action())}>
                    <Text class={`text-(--size-label) ${confirmSync() === action() ? "text-warn" : "text-muted-foreground"}`}>{syncing() === action() ? "…" : confirmSync() === action() ? t("sync.confirm", { action: t(`sync.${action()}`) }) : t(`sync.${action()}`)}</Text>
                  </Press>
                )}
              </Each>
              <If when={confirmSync()}>
                <IconButton small mark="×" label={t("common.cancel")} onPress={() => confirmSync.set(null)} />
              </If>
            </View>
            <If when={branchFormOpen()}>
              <View testID="git-branch-create-form" class="flex-row items-center gap-1.5 rounded-(--radius-control) border border-rule-soft bg-surface p-1.5">
                <Input
                  testID="git-branch-name"
                  accessibilityLabel={t("workspace.newBranch")}
                  value={branchName()}
                  onChange={(event) => branchName.set(event.value)}
                  placeholder={t("workspace.newBranch")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  size="sm"
                  class="flex-1 min-w-0 font-mono"
                />
                <Press variant="primary"
                  size="sm"
                  testID="git-branch-create"
                  label={t("workspace.newBranch")}
                  disabled={!branchName().trim()}
                  onPress={() => {
                    const name = branchName().trim();
                    if (!name) return;
                    void store.workbench.createGitBranch(name).then((ok) => {
                      if (!ok) return;
                      branchName.set("");
                      branchFormOpen.set(false);
                    });
                  }}
                >
                  <Text class="text-(--size-label) font-medium">{t("common.create")}</Text>
                </Press>
              </View>
            </If>
            <If when={branchManageOpen()}>
              <View testID="git-branch-manage" class="flex-col gap-2 rounded-(--radius-control) border border-rule-soft bg-surface p-2">
                <View class="flex-row items-center gap-1.5">
                  <Input
                    testID="git-branch-rename-input"
                    accessibilityLabel={t("workspace.branchNewName")}
                    value={branchRename()}
                    onChange={(event) => branchRename.set(event.value)}
                    onSubmit={() => void renameCurrentBranch()}
                    placeholder={t("workspace.branchNewName")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    size="sm"
                    class="flex-1 min-w-0 font-mono"
                  />
                  <Press variant="primary"
                    size="sm"
                    testID="git-branch-rename"
                    label={t("workspace.renameBranch")}
                    disabled={!branchRename().trim() || branchRename().trim() === branch() || branchBusy() !== null}
                    onPress={() => void renameCurrentBranch()}
                  >
                    <Text class="text-(--size-label) font-medium">
                      {t("workspace.renameBranch")}
                    </Text>
                  </Press>
                </View>
                <View class="flex-col gap-0.5">
                  <Each of={store.workbench.gitBranches()} key={(item) => item.name}>
                    {(item) => (
                      <View class="flex-row items-center gap-1.5 min-h-7">
                        <Text class="flex-1 min-w-0 text-(--size-caption) font-mono text-ink" style={{ numberOfLines: 1 }}>
                          {item().name}
                        </Text>
                        <If when={!item().current}>
                          <Press
                            testID={`git-branch-delete-${item().name}`}
                            label={t("workspace.deleteBranch")}
                            disabled={branchBusy() !== null}
                            variant="outline"
                            size="xs"
                            onPress={() => void removeBranch(item().name)}
                          >
                            <Text class={`text-(--size-caption) ${deleteArm() === item().name ? "text-danger" : "text-muted-foreground"}`}>
                              {deleteArm() === item().name
                                ? t("workspace.confirmDeleteBranch")
                                : t("workspace.deleteBranch")}
                            </Text>
                          </Press>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
                <View class="flex-col gap-0.5 border-t border-rule-soft pt-1.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="flex-1 text-(--size-caption) font-medium text-subtle">
                      {t("workspace.worktrees")}
                    </Text>
                    <Press
                      testID="git-worktree-prune"
                      label={t("workspace.pruneWorktrees")}
                      variant="outline"
                      size="xs"
                      onPress={() => void store.workbench.pruneGitWorktrees()}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {t("workspace.pruneWorktrees")}
                      </Text>
                    </Press>
                  </View>
                  <Each of={store.workbench.gitWorktrees()} key={(item) => item.path}>
                    {(item) => (
                      <Text
                        testID={`git-worktree-${item().branch ?? "detached"}`}
                        class="text-(--size-caption) font-mono text-muted-foreground"
                        style={{ numberOfLines: 1 }}
                      >
                        {item().branch ?? "detached"} · {item().path}
                      </Text>
                    )}
                  </Each>
                </View>
              </View>
            </If>
            <View class={split() ? "flex-row items-start gap-4" : "flex-col gap-2"}>
              <View testID="git-changes" class={split() ? "w-[320px] shrink-0 gap-1.5" : "w-full gap-1.5"}>
                <If
                  when={(status()?.files.length ?? 0) > 0}
                  else={<Text class="text-(--size-caption) text-subtle">{t("workspace.clean")}</Text>}
                >
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Text class="flex-1 min-w-[72px] text-(--size-label) font-semibold text-ink">{t("workspace.changes")} · {status()?.files.length}</Text>
                    <If when={hasUnstaged()}>
                      <Press
                        testID="git-stage-all"
                        label={t("workspace.stageAll")}
                        disabled={busy() !== null}
                        variant="outline"
                        size="xs"
                        onPress={() => void actAll("stage")}
                      >
                        <Text class="text-(--size-caption) text-muted-foreground">
                          {busy() === "*" ? "…" : t("workspace.stageAll")}
                        </Text>
                      </Press>
                    </If>
                    <If when={stagedCount() > 0}>
                      <Press
                        testID="git-unstage-all"
                        label={t("workspace.unstageAll")}
                        disabled={busy() !== null}
                        variant="outline"
                        size="xs"
                        onPress={() => void actAll("unstage")}
                      >
                        <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.unstageAll")}</Text>
                      </Press>
                    </If>
                  </View>
                  <View class="flex-col gap-px">
                    <Input testID="git-change-search" accessibilityLabel={t("review.searchFiles")}
                      placeholder={t("review.searchFiles")} value={changeQuery()}
                      onChange={(event) => changeQuery.set(event.value)} size="sm" class="w-full mb-1.5" />
                    <Tabs
                      value={changeSource()}
                      onChange={({ value }) => changeSource.set(value as "all" | "staged" | "unstaged")}
                    >
                      <TabsList role="radiogroup" variant="default" size="xs" accessibilityLabel={t("workspace.changes")} class="self-start">
                        <Each of={["all", "staged", "unstaged"] as const} key={(source) => source}>
                          {(source) => (
                            <TabsTrigger value={source()} testID={`git-filter-${source()}`}>
                              {t(`review.${source()}`)}
                            </TabsTrigger>
                          )}
                        </Each>
                      </TabsList>
                    </Tabs>
                    <If when={!changes().length}>
                      <Text class="text-(--size-caption) text-subtle">{t("review.noMatches")}</Text>
                    </If>
                    <Scroll testID="git-change-list" scrollbar class={split() ? "max-h-[480px]" : "max-h-[192px]"} contentClass="gap-px">
                      <Each of={changes()} key={(change) => change.path}>
                        {(change) => {
                          const slash = () => change().path.lastIndexOf("/");
                          return (
                            <View class="flex-row items-center gap-0.5 rounded-(--radius-control)">
                              <Press row selected={diff()?.path === change().path}
                                testID={`git-change-${change().path}`} tooltip={hint(change().path)}
                                label={t("workspace.viewDiff", { path: change().path })}
                                onPress={() => void store.workbench.loadGitDiff(change().path)}
                                class="flex-1 min-w-0 min-h-8 px-1.5 justify-start gap-1.5"
                                style={transitionStyle("background-color", "fast")}>
                                <Text class="w-5 shrink-0 text-(--size-caption) font-mono text-muted-foreground">{change().status}</Text>
                                <Text class="shrink min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                                  {change().path.slice(slash() + 1)}
                                </Text>
                                <If when={slash() > 0}>
                                  <Text class="flex-1 min-w-0 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                                    {change().path.slice(0, slash())}
                                  </Text>
                                </If>
                              </Press>
                              <If when={change().unstaged && changeSource() !== "staged"}>
                                <Press testID={`git-stage-${change().path}`} label={t("workspace.stageFile", { path: change().path })}
                                  disabled={busy() !== null} size="xs" onPress={() => void act(change().path, "stage")}>
                                  <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.stage")}</Text>
                                </Press>
                              </If>
                              <If when={change().staged && changeSource() !== "unstaged"}>
                                <Press testID={`git-unstage-${change().path}`} label={t("workspace.unstageFile", { path: change().path })}
                                  disabled={busy() !== null} size="xs" onPress={() => void act(change().path, "unstage")}>
                                  <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.unstage")}</Text>
                                </Press>
                              </If>
                            </View>
                          );
                        }}
                      </Each>
                    </Scroll>
                  </View>
                </If>
              </View>
              <If when={diff()}>
                <View testID="git-review" class={split() ? "flex-1 min-w-0 gap-1.5" : "w-full gap-1.5"}>
                  <View class="flex-col gap-1">
                    <Text
                      testID="git-diff-path"
                      class="min-w-0 text-(--size-caption) font-mono text-subtle"
                      style={{ numberOfLines: 1 }}
                    >
                      {diff()?.path ?? t("workspace.allChanges")}
                    </Text>
                    <View class="flex-row flex-wrap items-center gap-1">
                    <Press
                      testID="git-diff-whitespace"
                      label={t("workspace.toggleWhitespace")}
                      selected={ignoreWhitespace()}
                      variant={ignoreWhitespace() ? "secondary" : "ghost"}
                      size="xs"
                      onPress={() => store.setGitIgnoreWhitespace(!ignoreWhitespace())}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {t("workspace.ignoreWhitespace")}
                      </Text>
                    </Press>
                    <Press
                      testID="git-diff-layout"
                      label={t("workspace.toggleDiffLayout")}
                      variant="ghost"
                      size="xs"
                      onPress={() => store.setGitDiffLayout(diffLayout() === "unified" ? "split" : "unified")}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {diffLayout() === "unified" ? t("workspace.diffSplit") : t("workspace.diffUnified")}
                      </Text>
                    </Press>
                    <Press
                      testID="git-open-file"
                      label={t("workspace.openFile")}
                      variant="ghost"
                      size="xs"
                      disabled={!diff()?.path}
                      onPress={() => {
                        const path = diff()?.path;
                        if (!path) return;
                        store.rightTab.set("files");
                        void store.workbench.revealWorkspaceFile(path);
                      }}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.open")}</Text>
                    </Press>
                    <Press
                      testID="git-copy-diff"
                      label={t("workspace.copyDiff")}
                      variant="ghost"
                      size="xs"
                      onPress={() => {
                        void Clipboard.writeText(diff()?.patch ?? "").then(
                          () => store.showNotice(t("workspace.diffCopied")),
                          () => store.showNotice(t("workspace.copyFailed")),
                        );
                      }}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">{t("common.copy")}</Text>
                    </Press>
                    <Press
                      testID="git-diff-all"
                      label={t("workspace.allChanges")}
                      variant="ghost"
                      size="xs"
                      onPress={() => void store.workbench.loadGitDiff(null)}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.all")}</Text>
                    </Press>
                    <If when={diff()?.truncated}>
                      <Badge text={t("workspace.contentTruncated")} tone="warn" />
                    </If>
                    </View>
                  </View>
                  <If
                    when={(diff()?.patch.trim().length ?? 0) > 0}
                    else={<Text class="text-(--size-caption) text-subtle">{t("workspace.noTextDiff")}</Text>}
                  >
                    <View
                      testID="git-diff-view"
                      class="rounded-(--radius-inner) border border-rule-soft bg-card overflow-hidden"
                      style={{ height: patchHeight() }}
                    >
                      <DiffView
                        patch={diff()?.patch ?? ""}
                        layout={diffLayout()}
                        ignoreWhitespace={ignoreWhitespace()}
                        fontSize={12}
                        lineHeight={18}
                        annotations={annotations()}
                        selectLineOnPress={!!diff()?.path}
                        onLineSelectionChange={(event) => lineRange.set(diff()?.path ? event.range : null)}
                        renderAnnotation={(annotation) => {
                          const note = reviewNotes().find((item) => item.id === annotation.id);
                          if (!note) return <View />;
                          return (
                            <View class="flex-row items-start gap-2 px-2 py-1.5 bg-surface border-t border-rule-soft">
                              <If when={isReviewNoteStale(note, currentRevision())}>
                                <Badge text={t("attention.stale")} tone="warn" />
                              </If>
                              <Text class="flex-1 text-(--size-caption) text-ink leading-[1.5]">
                                {note.text}
                              </Text>
                              <IconButton
                                small
                                testID={`git-annotation-remove-${note.id}`}
                                mark="×"
                                label={t("workspace.removeReview")}
                                onPress={() => removeReviewNote(note.id)}
                              />
                            </View>
                          );
                        }}
                      />
                    </View>
                  </If>

                  <View testID="git-review-panel" class="flex-col gap-2 border-t border-rule-soft pt-3">
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Text class="flex-1 text-(--size-label) font-medium text-ink">{t("workspace.reviewNote")}</Text>
                      <Text class="text-(--size-caption) text-subtle">
                        {lineRange()
                          ? `${t(lineRange()?.side === "old" ? "workspace.lineOld" : "workspace.lineNew", { line: (lineRange()?.start ?? 0) + 1 })}${lineRange()?.end !== lineRange()?.start ? `-${(lineRange()?.end ?? 0) + 1}` : ""}`
                          : t("workspace.fileLevel")}
                      </Text>
                      <If when={lineRange() && diff()?.path}>
                        <Press
                          testID="git-hunk-stage"
                          label={t("workspace.stageHunk")}
                          disabled={hunkBusy()}
                          variant="outline"
                          size="xs"
                          onPress={() => void applyHunk("stage")}
                        >
                          <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.stageHunk")}</Text>
                        </Press>
                        <Press
                          testID="git-hunk-revert"
                          label={t("workspace.revertHunk")}
                          disabled={hunkBusy()}
                          variant="outline"
                          size="xs"
                          onPress={() => void applyHunk("revert")}
                        >
                          <Text class={`text-(--size-caption) ${revertArm() ? "text-danger" : "text-muted-foreground"}`}>
                            {revertArm() ? t("workspace.confirmRevertHunk") : t("workspace.revertHunk")}
                          </Text>
                        </Press>
                      </If>
                    </View>
                    <ReviewFeedback store={store} prefix="git" range={lineRange}
                      target={() => ({ path: diff()?.path ?? null, source: "diff", revision: currentRevision() })} />
                  </View>
                </View>
              </If>
            </View>
            <View class="flex-col gap-2 border-t border-rule-soft pt-3">
              <Text class="text-(--size-label) font-medium text-ink">{t("workspace.commitHeading")}</Text>
              <Textarea
                testID="git-commit-message"
                accessibilityLabel={t("workspace.commitMessage")}
                value={message()}
                onChange={(event) => message.set(event.value)}
                placeholder={t("workspace.commitMessage")}
                submitBehavior="newline"
                class="w-full min-h-[54px] max-h-[120px]"
              />
              <Press
                testID="git-commit"
                label={t("workspace.commitStaged")}
                variant={canCommit() ? "primary" : "outline"}
                size="sm"
                disabled={!canCommit()}
                onPress={() => void commit()}
                class="self-end"
              >
                <Text class="text-(--size-label) font-medium">
                  {committing() ? t("workspace.committing") : t("workspace.commit")}
                </Text>
              </Press>
            </View>
            <View testID="git-pr-status" class="flex-col gap-1.5 border-t border-rule-soft py-2">
              <View class="flex-row items-center gap-2">
                <Glyph mark="pull" class="text-muted-foreground" />
                <Text class="flex-1 min-w-0 text-(--size-label) font-semibold text-ink" style={{ numberOfLines: 1 }}>
                  {prStatus()?.repository ?? ""}
                </Text>
                <If when={prStatus()?.available && prStatus()?.mergeState}>
                  <Badge
                    text={prStatus()!.mergeState.toUpperCase()}
                    tone={
                      prStatus()?.mergeState === "clean"
                        ? "ok"
                        : prStatus()?.mergeState === "blocked"
                          ? "warn"
                          : "plain"
                    }
                  />
                </If>
                <Press testID="git-pr-open" label={t("pullRequest.title")} disabled={!prStatus()?.available}
                  variant="ghost" size="xs"
                  onPress={() => store.prDetailOpen.set(true)}>
                  <Text class="text-(--size-caption) text-muted-foreground">{t("pullRequest.view")}</Text>
                </Press>
                <IconButton
                  small
                  testID="git-pr-refresh"
                  mark="refresh"
                  label={t("workspace.prRefresh")}
                  disabled={prLoading()}
                  onPress={() => void store.workbench.loadGitPrStatus()}
                />
              </View>
              <If
                when={prStatus()?.available}
                else={
                  <Text class="text-(--size-caption) text-muted-foreground">
                    {prStatus()?.detail ?? (prLoading() ? "…" : t("workspace.prNoPr"))}
                  </Text>
                }
              >
                <If when={(prStatus()?.checks.total ?? 0) > 0}>
                  <View class="h-1 rounded-full overflow-hidden flex-row bg-rule-soft">
                    <View class="bg-verified" style={{ flex: prStatus()?.checks.successful ?? 0 }} />
                    <View class="bg-danger" style={{ flex: prStatus()?.checks.failing ?? 0 }} />
                    <View style={{ flex: Math.max(0, (prStatus()?.checks.total ?? 0) - (prStatus()?.checks.successful ?? 0) - (prStatus()?.checks.failing ?? 0)) }} />
                  </View>
                </If>
                <Text testID="git-pr-checks" class="text-(--size-caption) text-muted-foreground">
                  {prStatus()!.checks.total ? t("workspace.prChecks", prStatus()!.checks) : t("pullRequest.noChecks")}
                </Text>
                <Each of={prStatus()?.reasons ?? []} key={(reason) => reason.code + reason.message}>
                  {(reason) => (
                    <Text class="text-(--size-caption) text-warn">{reason().message || reason().code}</Text>
                  )}
                </Each>
              </If>
            </View>

            <View class="flex-col gap-2 border-t border-rule-soft pt-3">
              <View class="flex-row items-center gap-1.5">
                <Text class="flex-1 text-(--size-label) font-medium text-ink">{t("workspace.history")}</Text>
                <Text class="text-(--size-caption) text-subtle">
                  {t("workspace.commitCount", { count: historyCommits().length })}
                </Text>
              </View>
              <Input
                testID="git-history-search"
                accessibilityLabel={t("workspace.searchCommits")}
                value={historyQuery()}
                onChange={(event) => historyQuery.set(event.value)}
                placeholder={t("workspace.searchCommits")}
                autoCapitalize="none"
                autoCorrect={false}
                size="sm"
                class="w-full"
              />
              <If when={store.workbench.gitLog().length === 0}>
                <Text class="text-(--size-caption) text-subtle">{t("workspace.noCommits")}</Text>
              </If>
              <Each of={historyCommits()} key={(commit) => commit.hash}>
                {(commit) => (
                  <Press
                    row testID={`git-commit-${commit().short}`}
                    label={t("workspace.viewCommit", { short: commit().short })}
                    onPress={() => {
                      commitCompare.set(false);
                      void store.workbench.loadGitCommit(commit().hash);
                    }}
                    class="min-h-9 flex-row items-center gap-2 px-2 rounded-(--radius-control) hover:bg-hover/50"
                  >
                    <Text class="w-[54px] shrink-0 text-(--size-caption) font-mono text-subtle">
                      {commit().short}
                    </Text>
                    <Text
                      class="flex-1 min-w-0 text-(--size-label) text-ink"
                      style={{ numberOfLines: 1 }}
                    >
                      {commit().subject}
                    </Text>
                    <Text class="shrink-0 text-(--size-caption) text-subtle">
                      {commit().author}
                    </Text>
                  </Press>
                )}
              </Each>
              <If when={store.workbench.gitCommitDiff()}>
                <View testID="git-commit-detail" class="flex-col gap-1.5 border-t border-rule-soft pt-1.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-(--size-caption) font-mono text-subtle">
                      {store.workbench.gitCommitDiff()?.hash.slice(0, 7)}
                    </Text>
                    <If when={store.workbench.gitCommitDiff()?.truncated}>
                      <Badge text={t("workspace.contentTruncated")} tone="warn" />
                    </If>
                    <View class="flex-1" />
                    <Press
                      testID="git-commit-compare-toggle"
                      label={commitCompare() ? t("workspace.showCommit") : t("workspace.compareWorking")}
                      variant="outline"
                      size="xs"
                      onPress={() => {
                        const diff = store.workbench.gitCommitDiff();
                        if (!diff) return;
                        const next = !commitCompare();
                        commitCompare.set(next);
                        if (next) void store.workbench.loadGitCommitCompare(diff.hash);
                        else void store.workbench.loadGitCommit(diff.hash);
                      }}
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {commitCompare() ? t("workspace.showCommit") : t("workspace.compareWorking")}
                      </Text>
                    </Press>
                  </View>
                  <If
                    when={(store.workbench.gitCommitDiff()?.patch.trim().length ?? 0) > 0}
                    else={
                      <Text class="text-(--size-caption) text-subtle">
                        {t("workspace.noCommitDiff")}
                      </Text>
                    }
                  >
                    <View
                      testID="git-commit-diff"
                      class="rounded-(--radius-inner) border border-rule-soft bg-card overflow-hidden"
                      style={{ height: 240 }}
                    >
                      <DiffView
                        patch={store.workbench.gitCommitDiff()?.patch ?? ""}
                        layout={diffLayout()}
                        ignoreWhitespace={ignoreWhitespace()}
                        fontSize={12}
                        lineHeight={18}
                      />
                    </View>
                  </If>
                </View>
              </If>
            </View>
          </If>
        </If>
      </View>
    </Scroll>
  );
}
