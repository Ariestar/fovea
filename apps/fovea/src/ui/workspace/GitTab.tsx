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
import { Input, Tabs, TabsList, TabsTrigger } from "nsh-ui";

/** Git status, history and diff review for the selected workspace. */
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
  const stagedCount = () => (status()?.files ?? []).filter((change) => change.staged).length;
  const lineRange = signal<DiffLineRange | null>(null);
  const commitCompare = signal(false);
  const diffLayout = () => store.gitDiffLayout();
  const ignoreWhitespace = () => store.gitIgnoreWhitespace();
  const historyQuery = signal("");
  const prStatus = () => store.workbench.gitPrStatus();
  const prLoading = () => store.workbench.gitPrLoading();
  const historyCommits = () => {
    const needle = historyQuery().trim().toLowerCase();
    if (!needle) return store.workbench.gitLog();
    return store.workbench.gitLog().filter((commit) =>
      `${commit.short} ${commit.subject} ${commit.author}`.toLowerCase().includes(needle),
    );
  };
  effect(() => {
    store.terminalScopeKey();
    changeQuery.set("");
    changeSource.set("all");
    historyQuery.set("");
    lineRange.set(null);
    commitCompare.set(false);
  });
  effect(() => {
    diff()?.path;
    lineRange.set(null);
  });
  effect(() => {
    status()?.branch;
    if (store.connection() === "online") untracked(() => void store.workbench.loadGitPrStatus());
  });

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
  const refresh = async () => {
    const current = diff();
    const path = current?.path ?? null;
    const scope = store.terminalScopeKey();
    await store.workbench.refreshWorkspace();
    if (current && scope === store.terminalScopeKey()) await store.workbench.loadGitDiff(path);
  };
  const patchHeight = computed(() => {
    const patch = diff()?.patch ?? "";
    let lines = 1;
    for (let i = 0; i < patch.length && lines < (wide() ? 32 : 20); i++) {
      if (patch[i] === "\n") lines++;
    }
    return Math.min(wide() ? 576 : 360, Math.max(108, (lines + 1) * 18));
  });
  const motion = enterMotion("rise", "fast");
  return (
    <Scroll class="flex-1" contentClass="p-3" scrollbar style={motion.style}>
      <View class="flex-col gap-2" onLayout={({ bounds }) => wide.set(bounds.size.width >= 800)}>
        <View class="flex-row items-center gap-1.5">
          <Text class="flex-1 text-(--size-caption) font-medium text-muted-foreground">
            {t("workspace.stagedCount", { count: stagedCount() })}
          </Text>
          <IconButton
            small
            testID="git-refresh"
            mark="refresh"
            label={t("workspace.refreshGit")}
            onPress={() => void refresh()}
          />
        </View>
        <If when={store.workbench.workspaceError()}>
          <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
            {store.workbench.workspaceError() ?? ""}
          </Text>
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
            <View class={split() ? "flex-row items-start gap-4" : "flex-col gap-2"}>
              <View testID="git-changes" class={split() ? "w-[320px] shrink-0 gap-1.5" : "w-full gap-1.5"}>
                <If
                  when={(status()?.files.length ?? 0) > 0}
                  else={<Text class="text-(--size-caption) text-subtle">{t("workspace.clean")}</Text>}
                >
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Text class="flex-1 min-w-[72px] text-(--size-label) font-semibold text-ink">{t("workspace.changes")} · {status()?.files.length}</Text>
                  </View>
                  <View class="flex-col gap-px">
                    <View class="flex-row items-center gap-1 mb-1.5">
                      <Input testID="git-change-search" accessibilityLabel={t("review.searchFiles")}
                        placeholder={t("review.searchFiles")} value={changeQuery()}
                        onChange={(event) => changeQuery.set(event.value)} size="sm" class="flex-1 min-w-0" />
                      <If when={changeQuery()}>
                        <IconButton
                          small
                          testID="git-change-search-clear"
                          mark="×"
                          label={t("common.clear")}
                          onPress={() => changeQuery.set("")}
                        />
                      </If>
                    </View>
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
                      disabled={!(diff()?.patch.trim())}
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
                      selected={!diff()?.path}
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
                    </View>
                    <ReviewFeedback store={store} prefix="git" range={lineRange}
                      target={() => ({ path: diff()?.path ?? null, source: "diff", revision: currentRevision() })} />
                  </View>
                </View>
              </If>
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
              <View class="flex-row items-center gap-1">
                <Input
                  testID="git-history-search"
                  accessibilityLabel={t("workspace.searchCommits")}
                  value={historyQuery()}
                  onChange={(event) => historyQuery.set(event.value)}
                  placeholder={t("workspace.searchCommits")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  size="sm"
                  class="flex-1 min-w-0"
                />
                <If when={historyQuery()}>
                  <IconButton
                    small
                    testID="git-history-search-clear"
                    mark="×"
                    label={t("common.clear")}
                    onPress={() => historyQuery.set("")}
                  />
                </If>
              </View>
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
