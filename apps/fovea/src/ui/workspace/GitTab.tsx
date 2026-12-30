import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { DiffView, Input, Select } from "nsh/base";
import type { DiffAnnotation, DiffLineRange } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Glyph, Press } from "../atoms";
import { enterMotion, transitionStyle } from "../motion";
import {
  addReviewNote,
  formatReviewNotes,
  notesForScope,
  removeReviewNote,
  reviewNotes,
  reviewStorageError,
} from "../review";
import type { FoveaStore } from "../../store";

/** Git status, staging, commit and diff review for the selected workspace. */
export function GitTab(props: { store: FoveaStore }) {
  const store = props.store;
  const status = () => store.gitStatus();
  const diff = () => store.gitDiff();
  const branch = () => status()?.branch ?? "HEAD";
  const scope = () => store.key() ?? `agent:${store.agent()?.id ?? "none"}`;
  const notes = () =>
    diff()?.path ? notesForScope(scope(), diff()?.path ?? null) : notesForScope(scope());
  const stagedCount = () => (status()?.files ?? []).filter((change) => change.staged).length;
  const busy = signal<string | null>(null);
  const message = signal("");
  const committing = signal(false);
  const pushing = signal(false);
  const switching = signal(false);
  const reviewText = signal("");
  const lineRange = signal<DiffLineRange | null>(null);
  const diffLayout = () => store.gitDiffLayout();
  const ignoreWhitespace = () => store.gitIgnoreWhitespace();
  const historyQuery = signal("");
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
  const historyCommits = () => {
    const needle = historyQuery().trim().toLowerCase();
    if (!needle) return store.gitLog();
    return store.gitLog().filter((commit) =>
      `${commit.short} ${commit.subject} ${commit.author}`.toLowerCase().includes(needle),
    );
  };
  effect(() => {
    diff()?.path;
    lineRange.set(null);
  });

  const act = async (path: string, action: "stage" | "unstage") => {
    if (busy()) return;
    busy.set(path);
    if (action === "stage") await store.stageGitFile(path);
    else await store.unstageGitFile(path);
    busy.set(null);
  };
  const commit = async () => {
    const text = message().trim();
    if (!text || committing()) return;
    committing.set(true);
    const ok = await store.commitGit(text);
    committing.set(false);
    if (ok) message.set("");
  };
  const actAll = async (action: "stage" | "unstage") => {
    if (busy()) return;
    busy.set("*");
    if (action === "stage") await store.stageAllGit();
    else await store.unstageAllGit();
    busy.set(null);
  };
  const hasUnstaged = () =>
    (status()?.files ?? []).some((change) => change.unstaged || !change.staged);
  const push = async () => {
    if (pushing()) return;
    pushing.set(true);
    await store.pushGit();
    pushing.set(false);
  };
  const switchBranch = async (name: string) => {
    if (switching() || name === branch()) return;
    switching.set(true);
    await store.switchGitBranch(name);
    switching.set(false);
  };
  const addNote = () => {
    const text = reviewText().trim();
    if (!text) return;
    const range = lineRange();
    addReviewNote({
      scope: scope(),
      path: diff()?.path ?? null,
      side: range?.side ?? "new",
      fileLevel: range === null,
      start: range?.start ?? 0,
      end: range?.end ?? 0,
      text,
    });
    reviewText.set("");
  };
  const attachNotes = () => {
    const current = notes();
    if (current.length === 0) return;
    const key = store.draftKey();
    if (!key) {
      store.showNotice(t("workspace.noComposer"));
      return;
    }
    const existing = store.drafts()[key] ?? "";
    const block = formatReviewNotes(current);
    store.setDraft(key, existing ? `${existing}\n\n${block}` : block);
    for (const note of current) removeReviewNote(note.id);
    store.showNotice(t("workspace.notesAttached"));
  };
  const annotations = (): DiffAnnotation[] =>
    notes().map((note) => ({ id: note.id, side: note.side, line: note.start }));

  const motion = enterMotion("rise", "fast");
  return (
    <Scroll class="flex-1" contentClass="px-(--space-panel) py-(--space-panel)" scrollbar style={motion.style}>
      <View class="flex-col gap-[12px]">
        <View class="flex-row items-center gap-[6px]">
          <View class="flex-1" />
          <Text class="text-(--size-caption) font-mono text-subtle">
            {t("workspace.stagedCount", { count: stagedCount() })}
          </Text>
          <Press
            testID="git-pr-toggle"
            label={t("workspace.createPr")}
            expanded={prOpen()}
            onPress={() => {
              const next = !prOpen();
              prOpen.set(next);
              if (next) prKey.set(`fovea-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
            }}
            class="h-[26px] px-[8px] rounded-(--radius-control) border border-rule-soft"
          >
            <Text class="text-(--size-caption) text-ink">PR</Text>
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
              onPress={() => void push()}
              class="h-[26px] px-[7px] rounded-(--radius-control) border border-rule-soft"
            >
              <Text class="text-(--size-caption) text-ink">
                {pushing() ? t("workspace.pushing") : t("workspace.pushShort")}
              </Text>
            </Press>
          </If>
          <Press
            testID="git-refresh"
            label={t("workspace.refreshGit")}
            onPress={() => void store.refreshWorkspace()}
            class="h-[26px] px-[7px]"
          >
            <Glyph mark="◷" />
          </Press>
        </View>
        <If when={store.workspaceError()}>
          <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
            {store.workspaceError() ?? ""}
          </Text>
        </If>
        <If when={prOpen()}>
          <View testID="git-pr-form" class="flex-col gap-[6px] rounded-(--radius-inner) border border-rule-soft bg-surface p-[8px]">
            <Text class="text-(--size-caption) font-medium text-subtle">{t("workspace.createPr")}</Text>
            <Input
              testID="git-pr-title"
              accessibilityLabel={t("workspace.prTitle")}
              value={prTitle()}
              onChange={(event) => prTitle.set(event.value)}
              placeholder={t("workspace.prTitle")}
              autoCapitalize="none"
              autoCorrect={false}
              class="h-[30px] px-[8px] rounded-(--radius-control) bg-card text-(--size-label) text-ink placeholder:text-subtle"
            />
            <Input
              testID="git-pr-body"
              accessibilityLabel={t("workspace.prBody")}
              value={prBody()}
              onChange={(event) => prBody.set(event.value)}
              placeholder={t("workspace.prBody")}
              multiline
              submitBehavior="newline"
              class="w-full min-h-[50px] px-[8px] py-[6px] rounded-(--radius-control) bg-card text-(--size-caption) text-ink placeholder:text-subtle"
              scrollbar={false}
            />
            <Input
              testID="git-pr-base"
              accessibilityLabel={t("workspace.prBase")}
              value={prBase()}
              onChange={(event) => prBase.set(event.value)}
              placeholder={t("workspace.prBase")}
              autoCapitalize="none"
              autoCorrect={false}
              class="h-[30px] px-[8px] rounded-(--radius-control) bg-card text-(--size-caption) text-ink placeholder:text-subtle"
            />
            <View class="flex-row items-center gap-[6px]">
              <Press
                testID="git-pr-draft"
                label={t("workspace.prDraft")}
                selected={prDraft()}
                onPress={() => prDraft.set(!prDraft())}
                class={`h-[26px] px-[8px] rounded-(--radius-control) border ${prDraft() ? "border-ring bg-card" : "border-rule-soft"}`}
              >
                <Text class="text-(--size-caption) text-ink">{t("workspace.prDraft")}</Text>
              </Press>
              <View class="flex-1" />
              <Press
                testID="git-pr-cancel"
                label={t("common.cancel")}
                onPress={() => { prOpen.set(false); prError.set(null); }}
                class="h-[26px] px-[8px]"
              >
                <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
              </Press>
              <Press
                testID="git-pr-submit"
                label={t("workspace.createPr")}
                disabled={!prTitle().trim() || prBusy()}
                onPress={() => {
                  if (prBusy() || !prTitle().trim()) return;
                  prBusy.set(true);
                  prError.set(null);
                  void store.createGitPr({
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
                class="h-[26px] px-[9px] rounded-(--radius-control) bg-ink"
              >
                <Text class="text-(--size-caption) text-background font-medium">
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
            <View class="flex-row items-center gap-[7px]">
              <If
                when={store.gitBranches().length > 0}
                else={<Badge text={branch()} tone="ok" />}
              >
                <Select
                  accessibilityLabel={t("workspace.switchBranch")}
                  items={store.gitBranches().map((item) => ({
                    value: item.name,
                    title: item.name,
                  }))}
                  value={branch()}
                  searchable
                  searchAccessibilityLabel={t("workspace.searchBranches")}
                  searchPlaceholder={t("workspace.searchBranches")}
                  onChange={({ value }) => {
                    if (value) void switchBranch(value);
                  }}
                  popupClass="rounded-(--radius-inner) border border-rule bg-card p-[4px] shadow-[0_12px_32px_rgba(0,0,0,0.12)]"
                  itemClass="min-h-[30px] px-[10px] rounded-(--radius-control) text-(--size-caption) font-mono text-ink focus:bg-surface selected:bg-surface"
                  renderItem={(entry) => (
                    <Text
                      testID={`git-branch-option-${entry.value}`}
                      class="flex-1 min-w-0 text-(--size-caption) font-mono text-ink"
                      style={{ numberOfLines: 1 }}
                    >
                      {entry.title}
                    </Text>
                  )}
                  trigger={
                    <View
                      testID="git-branch-menu"
                      class="h-[26px] max-w-[220px] flex-row items-center gap-[4px] px-[8px] rounded-(--radius-control) border border-rule-soft bg-surface hover:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                      style={transitionStyle("background-color, border-color", "fast")}
                    >
                      <Text
                        class="min-w-0 text-(--size-caption) font-mono text-ink"
                        style={{ numberOfLines: 1 }}
                      >
                        {branch()}
                      </Text>
                      <Glyph mark="▾" />
                    </View>
                  }
                />
              </If>
              <Press
                testID="git-branch-new-toggle"
                label={t("workspace.newBranch")}
                expanded={branchFormOpen()}
                onPress={() => branchFormOpen.set(!branchFormOpen())}
                class="h-[26px] px-[7px] rounded-(--radius-control) border border-rule-soft"
              >
                <Glyph mark="＋" />
              </Press>
              <If when={(status()?.ahead ?? 0) > 0 || (status()?.behind ?? 0) > 0}>
                <Text class="text-(--size-caption) font-mono text-subtle">
                  ↑{status()?.ahead ?? 0} ↓{status()?.behind ?? 0}
                </Text>
              </If>
            </View>

            <If when={branchFormOpen()}>
              <View testID="git-branch-create-form" class="flex-row items-center gap-[6px] rounded-(--radius-control) border border-rule-soft bg-surface p-[6px]">
                <Input
                  testID="git-branch-name"
                  accessibilityLabel={t("workspace.newBranch")}
                  value={branchName()}
                  onChange={(event) => branchName.set(event.value)}
                  placeholder={t("workspace.newBranch")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  class="flex-1 min-w-0 h-[28px] px-[7px] rounded-(--radius-control) bg-card text-(--size-caption) font-mono text-ink"
                />
                <Press
                  testID="git-branch-create"
                  label={t("workspace.newBranch")}
                  disabled={!branchName().trim()}
                  onPress={() => {
                    const name = branchName().trim();
                    if (!name) return;
                    void store.createGitBranch(name).then((ok) => {
                      if (!ok) return;
                      branchName.set("");
                      branchFormOpen.set(false);
                    });
                  }}
                  class="h-[26px] px-[8px] rounded-(--radius-control) bg-ink"
                >
                  <Text class="text-(--size-caption) text-background font-medium">{t("common.create")}</Text>
                </Press>
              </View>
            </If>
            <If
              when={(status()?.files.length ?? 0) > 0}
              else={<Text class="text-(--size-caption) text-subtle">{t("workspace.clean")}</Text>}
            >
              <View class="flex-row items-center gap-[6px]">
                <Text class="flex-1 text-(--size-caption) font-medium text-subtle">{t("workspace.changes")}</Text>
                <If when={hasUnstaged()}>
                  <Press
                    testID="git-stage-all"
                    label={t("workspace.stageAll")}
                    disabled={busy() !== null}
                    onPress={() => void actAll("stage")}
                    class="h-[24px] px-[6px] rounded-(--radius-control) border border-rule-soft bg-surface"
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
                    onPress={() => void actAll("unstage")}
                    class="h-[24px] px-[6px] rounded-(--radius-control) border border-rule-soft bg-surface"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">Unstage all</Text>
                  </Press>
                </If>
              </View>
              <View class="flex-col gap-[1px]">
                <Each of={status()?.files ?? []} key={(change) => change.path}>
                  {(change) => (
                    <View class="flex-row items-center gap-[2px] rounded-(--radius-control) hover:bg-hover/50">
                      <Press
                        testID={`git-change-${change().path}`}
                        label={t("workspace.viewDiff", { path: change().path })}
                        onPress={() => void store.loadGitDiff(change().path)}
                        class="flex-1 min-h-[34px] px-[7px] justify-start gap-[8px]"
                        style={transitionStyle("background-color", "fast")}
                      >
                        <Text
                          class={`w-[18px] shrink-0 text-(--size-caption) font-mono ${
                            change().staged ? "text-muted-foreground" : "text-warn"
                          }`}
                        >
                          {change().status}
                        </Text>
                        <Text
                          class="flex-1 min-w-0 text-(--size-label) text-ink"
                          style={{ numberOfLines: 1 }}
                        >
                          {change().path}
                        </Text>
                      </Press>
                      <If when={change().staged || change().unstaged}>
                        <Press
                          testID={
                            change().staged
                              ? `git-unstage-${change().path}`
                              : `git-stage-${change().path}`
                          }
                          label={
                            change().staged
                              ? t("workspace.unstageFile", { path: change().path })
                              : t("workspace.stageFile", { path: change().path })
                          }
                          disabled={busy() === change().path}
                          onPress={() =>
                            void act(change().path, change().staged ? "unstage" : "stage")
                          }
                          class="h-[26px] px-[7px] shrink-0 rounded-(--radius-control)"
                        >
                          <Text class="text-(--size-caption) text-muted-foreground">
                            {busy() === change().path
                              ? "…"
                              : change().staged
                                ? t("workspace.unstage")
                                : t("workspace.stage")}
                          </Text>
                        </Press>
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            <View class="flex-col gap-[6px] rounded-(--radius-inner) border border-rule-soft bg-surface p-[8px]">
              <Text class="text-(--size-caption) font-medium text-subtle">{t("workspace.commitHeading")}</Text>
              <Input
                testID="git-commit-message"
                accessibilityLabel={t("workspace.commitMessage")}
                value={message()}
                onChange={(event) => message.set(event.value)}
                placeholder={t("workspace.commitMessage")}
                multiline
                submitBehavior="newline"
                class="w-full min-h-[54px] max-h-[120px] px-[8px] py-[6px] rounded-(--radius-control) bg-card text-(--size-label) leading-[1.5] text-ink placeholder:text-subtle"
                scrollbar={false}
              />
              <Press
                testID="git-commit"
                label={t("workspace.commitStaged")}
                disabled={!message().trim() || committing() || stagedCount() === 0}
                onPress={() => void commit()}
                class="h-[30px] px-[11px] self-start bg-ink rounded-(--radius-control)"
              >
                <Text class="text-(--size-caption) text-background font-medium">
                  {committing() ? t("workspace.committing") : t("workspace.commit")}
                </Text>
              </Press>
            </View>

            <If when={diff()}>
              <View class="flex-col gap-[6px]">
                <View class="flex-row items-center gap-[6px]">
                  <Text
                    testID="git-diff-path"
                    class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
                    style={{ numberOfLines: 1 }}
                  >
                    {diff()?.path ?? t("workspace.allChanges")}
                  </Text>
                  <Press
                    testID="git-diff-whitespace"
                    label={t("workspace.toggleWhitespace")}
                    selected={ignoreWhitespace()}
                    onPress={() => store.setGitIgnoreWhitespace(!ignoreWhitespace())}
                    class={`h-[24px] px-[6px] rounded-(--radius-control) ${ignoreWhitespace() ? "bg-surface" : ""}`}
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">
                      {t("workspace.ignoreWhitespace")}
                    </Text>
                  </Press>
                  <Press
                    testID="git-diff-layout"
                    label={t("workspace.toggleDiffLayout")}
                    onPress={() => store.setGitDiffLayout(diffLayout() === "unified" ? "split" : "unified")}
                    class="h-[24px] px-[6px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">
                      {diffLayout() === "unified" ? t("workspace.diffSplit") : t("workspace.diffUnified")}
                    </Text>
                  </Press>
                  <Press
                    testID="git-open-file"
                    label={t("workspace.openFile")}
                    disabled={!diff()?.path}
                    onPress={() => {
                      const path = diff()?.path;
                      if (!path) return;
                      store.rightTab.set("files");
                      void store.revealWorkspaceFile(path);
                    }}
                    class="h-[24px] px-[6px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.open")}</Text>
                  </Press>
                  <Press
                    testID="git-copy-diff"
                    label={t("workspace.copyDiff")}
                    onPress={() => {
                      void Clipboard.writeText(diff()?.patch ?? "").then(
                        () => store.showNotice(t("workspace.diffCopied")),
                        () => store.showNotice(t("workspace.copyFailed")),
                      );
                    }}
                    class="h-[24px] px-[6px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">{t("common.copy")}</Text>
                  </Press>
                  <Press
                    testID="git-diff-all"
                    label={t("workspace.allChanges")}
                    onPress={() => void store.loadGitDiff(null)}
                    class="h-[24px] px-[6px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.all")}</Text>
                  </Press>
                  <If when={diff()?.truncated}>
                    <Badge text={t("workspace.contentTruncated")} tone="warn" />
                  </If>
                </View>
                <If
                  when={(diff()?.patch.trim().length ?? 0) > 0}
                  else={<Text class="text-(--size-caption) text-subtle">{t("workspace.noTextDiff")}</Text>}
                >
                  <View
                    testID="git-diff-view"
                    class="rounded-(--radius-inner) border border-rule-soft bg-card overflow-hidden"
                    style={{ height: 360 }}
                  >
                    <DiffView
                      patch={diff()?.patch ?? ""}
                      layout={diffLayout()}
                      ignoreWhitespace={ignoreWhitespace()}
                      fontSize={12}
                      lineHeight={18}
                      annotations={annotations()}
                      onLineSelectionChange={(event) => lineRange.set(event.range)}
                      renderAnnotation={(annotation) => {
                        const note = reviewNotes().find((item) => item.id === annotation.id);
                        if (!note) return <View />;
                        return (
                          <View class="flex-row items-start gap-[8px] px-[8px] py-[6px] bg-surface border-t border-rule-soft">
                            <Text class="flex-1 text-(--size-caption) text-ink leading-[1.5]">
                              {note.text}
                            </Text>
                            <Press
                              testID={`git-review-remove-${note.id}`}
                              label={t("workspace.removeReview")}
                              onPress={() => removeReviewNote(note.id)}
                              class="w-[22px] h-[22px] shrink-0"
                            >
                              <Glyph mark="×" />
                            </Press>
                          </View>
                        );
                      }}
                    />
                  </View>
                </If>

                <View testID="git-review-panel" class="flex-col gap-[6px] rounded-(--radius-inner) border border-rule-soft bg-surface p-[8px]">
                  <If when={reviewStorageError()}>
                    <Text testID="review-storage-error" class="text-(--size-caption) text-warn">
                      {t("workspace.reviewStorageError")}
                    </Text>
                  </If>
                  <View class="flex-row items-center gap-[6px]">
                    <Text class="flex-1 text-(--size-caption) font-medium text-subtle">{t("workspace.reviewNote")}</Text>
                    <Text class="text-(--size-caption) text-subtle">
                      {lineRange()
                        ? `${t(lineRange()?.side === "old" ? "workspace.lineOld" : "workspace.lineNew", { line: (lineRange()?.start ?? 0) + 1 })}${lineRange()?.end !== lineRange()?.start ? `-${(lineRange()?.end ?? 0) + 1}` : ""}`
                        : t("workspace.fileLevel")}
                    </Text>
                  </View>
                  <Input
                    testID="git-review-note"
                    accessibilityLabel={t("workspace.addReview")}
                    value={reviewText()}
                    onChange={(event) => reviewText.set(event.value)}
                    placeholder={t("workspace.reviewPlaceholder")}
                    multiline
                    submitBehavior="newline"
                    class="w-full min-h-[52px] px-[8px] py-[6px] rounded-(--radius-control) bg-card text-(--size-caption) leading-[1.55] text-ink placeholder:text-subtle"
                    scrollbar={false}
                  />
                  <View class="flex-row items-center gap-[6px]">
                    <Press
                      testID="git-review-add"
                      label={t("workspace.addReview")}
                      disabled={!reviewText().trim()}
                      onPress={addNote}
                      class="h-[28px] px-[9px] rounded-(--radius-control) border border-rule-soft"
                    >
                      <Text class="text-(--size-caption) text-ink">{t("workspace.addNote")}</Text>
                    </Press>
                    <Press
                      testID="git-review-attach"
                      label={t("workspace.attachNotes")}
                      disabled={notes().length === 0}
                      onPress={attachNotes}
                      class="h-[28px] px-[9px] rounded-(--radius-control) bg-ink"
                    >
                      <Text class="text-(--size-caption) text-background font-medium">
                        {t("workspace.attach")}
                      </Text>
                    </Press>
                  </View>
                  <Each of={notes()} key={(note) => note.id}>
                    {(note) => (
                      <View testID={`git-review-item-${note().id}`} class="flex-row items-start gap-[6px] pt-[2px]">
                        <Text class="flex-1 text-(--size-caption) text-muted-foreground leading-[1.5]">
                          {note().text}
                        </Text>
                        <Press
                          testID={`git-review-remove-${note().id}`}
                          label={t("workspace.removeReview")}
                          onPress={() => removeReviewNote(note().id)}
                          class="w-[22px] h-[22px] shrink-0"
                        >
                          <Glyph mark="×" />
                        </Press>
                      </View>
                    )}
                  </Each>
                </View>
              </View>
            </If>

            <View class="flex-col gap-[6px] rounded-(--radius-inner) border border-rule-soft bg-surface p-[8px]">
              <View class="flex-row items-center gap-[6px]">
                <Text class="flex-1 text-(--size-caption) font-medium text-subtle">{t("workspace.history")}</Text>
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
                class="h-[30px] px-[8px] rounded-(--radius-control) border border-rule-soft bg-card text-(--size-caption) text-ink placeholder:text-subtle"
              />
              <If when={store.gitLog().length === 0}>
                <Text class="text-(--size-caption) text-subtle">{t("workspace.noCommits")}</Text>
              </If>
              <Each of={historyCommits()} key={(commit) => commit.hash}>
                {(commit) => (
                  <Press
                    testID={`git-commit-${commit().short}`}
                    label={t("workspace.viewCommit", { short: commit().short })}
                    onPress={() => void store.loadGitCommit(commit().hash)}
                    class="min-h-[34px] flex-row items-center gap-[8px] px-[6px] rounded-(--radius-control) hover:bg-hover/50"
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
              <If when={store.gitCommitDiff()}>
                <View testID="git-commit-detail" class="flex-col gap-[6px] border-t border-rule-soft pt-[6px]">
                  <View class="flex-row items-center gap-[6px]">
                    <Text class="text-(--size-caption) font-mono text-subtle">
                      {store.gitCommitDiff()?.hash.slice(0, 7)}
                    </Text>
                    <If when={store.gitCommitDiff()?.truncated}>
                      <Badge text={t("workspace.contentTruncated")} tone="warn" />
                    </If>
                  </View>
                  <If
                    when={(store.gitCommitDiff()?.patch.trim().length ?? 0) > 0}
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
                        patch={store.gitCommitDiff()?.patch ?? ""}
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
