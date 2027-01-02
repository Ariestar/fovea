import { Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Popover } from "nsh-ui";
import type { FoveaStore } from "../store";
import { Chip, Glyph, hint, Press } from "./atoms";
import { MenuRow } from "./controls";
import { ProjectImport } from "./ProjectImport";
import { compactPath } from "./composerReferences";

function testIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** Project, branch and worktree selectors shown in the composer context layer. */
export function ComposerContext(props: { store: FoveaStore; compact?: boolean }) {
  const store = props.store;
  const projectOpen = signal(false);
  const branchOpen = signal(false);
  const worktreeOpen = signal(false);
  const busy = signal(false);
  const project = () => store.effectiveProject();
  const worktree = () => store.effectiveWorktree();
  const pendingIsolate = () => store.conversationId() === null && store.draftIsolateWorktree();
  const branches = () => store.workbench.gitBranches();
  const worktrees = () => store.workbench.gitWorktrees();
  const linkedWorktrees = () => worktrees().filter((item) => !item.main);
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
  const activeRun = () => store.currentRun() !== null;
  const editorDirty = () => store.workbench.workspaceDirty();
  const treeDirty = () => (store.workbench.gitStatus()?.files.length ?? 0) > 0;
  const blocked = () => busy() || activeRun() || store.connection() !== "online";
  const branchBlocked = () => blocked() || editorDirty() || treeDirty() || Object.values(store.runs()).some((run) => run.workspaceId === store.workspaceId());
  const worktreeBlocked = () => blocked() || editorDirty();
  const refresh = () => void store.loadWorkspaceContextOptions();
  const references = () => store.effectiveReferences();
  const isReference = (projectId: string) => references().some((item) => item.projectId === projectId);
  const referenceAccess = (projectId: string) =>
    references().find((item) => item.projectId === projectId)?.access === "writable";
  const toggleReference = async (projectId: string) => {
    if (blocked()) return;
    const current = references();
    const next = current.some((item) => item.projectId === projectId)
      ? current.filter((item) => item.projectId !== projectId)
      : [...current, { projectId, access: "read_only" as const }];
    busy.set(true);
    try {
      await store.setReferenceProjects(next);
    } finally {
      busy.set(false);
    }
  };
  const toggleReferenceAccess = async (projectId: string) => {
    if (blocked()) return;
    const next = references().map((item) =>
      item.projectId === projectId
        ? { ...item, access: item.access === "writable" ? "read_only" as const : "writable" as const }
        : item,
    );
    busy.set(true);
    try {
      await store.setReferenceProjects(next);
    } finally {
      busy.set(false);
    }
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
    if (ok) branchOpen.set(false);
  };
  const chooseMain = async () => {
    const current = project();
    if (!current || worktreeBlocked()) return;
    busy.set(true);
    const ok = await store.setProject(current.id, false);
    busy.set(false);
    if (ok) {
      await store.loadWorkspaceContextOptions();
      worktreeOpen.set(false);
    }
  };
  const chooseWorktree = async (path: string, branch: string, fromBranch = false) => {
    const current = project();
    if (!current || worktreeBlocked() || !branch) return;
    busy.set(true);
    const ok = await store.setProject(current.id, false, { path, branch });
    busy.set(false);
    if (ok) {
      await store.loadWorkspaceContextOptions();
      worktreeOpen.set(false);
      if (fromBranch) branchOpen.set(false);
    }
  };
  return (
    <View
      testID="composer-context-selectors"
      class={`flex-row flex-wrap items-center gap-1.5 min-w-0 ${props.compact ? "w-full" : "max-w-full"}`}
    >
      <Popover
        open={projectOpen()}
        onOpenChange={(event) => {
          projectOpen.set(event.open);
          if (event.open) refresh();
        }}
        placement="top"
        align="start"
        class="w-[340px] max-w-full p-2"
        trigger={
          <Chip testID="project-chip" label={t("composer.project")} expanded={projectOpen()} class="max-w-[170px] shrink">
            <Glyph mark="folder" class="text-muted-foreground" />
            <Text class="shrink min-w-0 text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
              {project()?.name ?? t("composer.noProject")}
            </Text>
            <Glyph mark="▾" class="text-subtle" />
          </Chip>
        }
      >
        <View class="flex-col gap-2">
          <View testID="project-picker-primary" class="flex-col gap-0.5">
            <Text class="px-1.5 pt-0.5 text-(--size-caption) text-subtle">{t("composer.primaryProject")}</Text>
            <Scroll class="max-h-[220px]" contentClass="gap-0.5">
              <Each of={store.projects()} key={(item) => item.id}>
                {(item) => (
                  <MenuRow
                    testID={`project-option-${item().id}`}
                    label={`${t("composer.project")} · ${item().name} · ${item().path}`}
                    selected={project()?.id === item().id}
                    disabled={busy()}
                    onPress={() => void chooseProject(item().id)}
                    class="min-h-10 py-1"
                  >
                    <View class="flex-col flex-1 min-w-0 gap-px">
                      <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                        {item().name}
                      </Text>
                      <Text
                        class="text-(--size-caption) font-mono text-subtle"
                        style={{ numberOfLines: 1 }}
                        tooltip={hint(item().path)}
                      >
                        {compactPath(item().path, 36)}
                      </Text>
                    </View>
                  </MenuRow>
                )}
              </Each>
              <MenuRow
                testID="project-option-none"
                label={t("a11y.noProject")}
                selected={!project()}
                disabled={busy()}
                onPress={() => void chooseProject(null)}
              >
                <Text class="text-(--size-label) text-muted-foreground">{t("composer.noProject")}</Text>
              </MenuRow>
            </Scroll>
          </View>

          <View testID="project-picker-context" class="flex-col gap-0.5 border-t border-rule-soft pt-2">
            <View class="flex-row items-center gap-2 px-1.5">
              <Text class="flex-1 text-(--size-caption) text-subtle">{t("composer.inContext")}</Text>
              <Text class="text-(--size-caption) tabular-nums text-subtle">{references().length}</Text>
            </View>
            <If when={!project()}>
              <Text class="px-1.5 py-1 text-(--size-caption) leading-[1.5] text-muted-foreground">
                {t("composer.selectProjectForContext")}
              </Text>
            </If>
            <If when={project()}>
              <If when={store.projects().some((item) => item.id !== project()?.id)}>
                <Scroll class="max-h-[200px]" contentClass="gap-0.5">
                  <Each of={store.projects().filter((item) => item.id !== project()?.id)} key={(item) => item.id}>
                    {(item) => (
                      <View class="flex-row items-center gap-1 min-w-0">
                        <MenuRow
                          testID={`reference-project-${item().id}`}
                          label={`${t("composer.inContext")} · ${item().name} · ${item().path}`}
                          selected={isReference(item().id)}
                          disabled={blocked()}
                          onPress={() => void toggleReference(item().id)}
                          class="flex-1 min-w-0"
                        >
                          <Glyph
                            mark={isReference(item().id) ? "check" : "＋"}
                            class={isReference(item().id) ? "text-ink" : "text-subtle"}
                          />
                          <View class="flex-col flex-1 min-w-0 gap-px">
                            <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                              {item().name}
                            </Text>
                            <Text
                              class="text-(--size-caption) font-mono text-subtle"
                              style={{ numberOfLines: 1 }}
                              tooltip={hint(item().path)}
                            >
                              {compactPath(item().path, 28)}
                            </Text>
                          </View>
                        </MenuRow>
                        <If when={isReference(item().id)}>
                          <Press
                            testID={`reference-access-${item().id}`}
                            label={t("composer.referenceAccessFor", {
                              name: item().name,
                              access: referenceAccess(item().id) ? t("composer.writable") : t("composer.readOnly"),
                            })}
                            tooltip={hint(t("composer.referenceAccessHint"))}
                            disabled={blocked()}
                            selected={referenceAccess(item().id)}
                            variant={referenceAccess(item().id) ? "secondary" : "ghost"}
                            size="xs"
                            onPress={() => void toggleReferenceAccess(item().id)}
                            class="shrink-0 gap-1 px-2 rounded-(--radius-control)"
                          >
                            <Glyph
                              mark="shield"
                              class={referenceAccess(item().id) ? "text-ink" : "text-subtle"}
                            />
                            <Text
                              class={`text-(--size-caption) font-medium ${
                                referenceAccess(item().id) ? "text-ink" : "text-muted-foreground"
                              }`}
                            >
                              {referenceAccess(item().id) ? t("composer.writable") : t("composer.readOnly")}
                            </Text>
                          </Press>
                        </If>
                      </View>
                    )}
                  </Each>
                </Scroll>
              </If>
              <If when={!store.projects().some((item) => item.id !== project()?.id)}>
                <Text class="px-1.5 py-1 text-(--size-caption) text-muted-foreground">
                  {t("composer.noOtherProjects")}
                </Text>
              </If>
            </If>
          </View>

          <View class="flex-col gap-1 border-t border-rule-soft pt-2">
            <Text class="px-1.5 text-(--size-caption) text-subtle">{t("workbench.addProject")}</Text>
            <ProjectImport store={store} onSelect={chooseProject} />
          </View>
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
          class="w-[340px] max-w-full p-2"
          trigger={
            <Chip testID="branch-chip" label={t("composer.branchChip")} expanded={branchOpen()} class="max-w-[200px] shrink">
              <Glyph mark="⑂" class="text-muted-foreground" />
              <Text
                testID="context-branch"
                class="shrink min-w-0 text-(--size-label) text-muted-foreground"
                style={{ numberOfLines: 1 }}
              >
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
                  <MenuRow
                    testID={`context-branch-${testIdPart(item().name)}`}
                    label={item().name}
                    selected={item().name === currentBranch()}
                    disabled={branchBlocked()}
                    onPress={() => void switchBranch(item().name)}
                  >
                    <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{item().name}</Text>
                  </MenuRow>
                )}
              </Each>
            </Scroll>
            <If when={!worktree() && !pendingIsolate() && linkedWorktrees().length > 0}>
              <View testID="branch-linked-worktrees" class="flex-col gap-0.5 border-t border-rule-soft mt-1 pt-1">
                <Text class="px-1.5 pt-0.5 text-(--size-caption) text-subtle">{t("composer.linkedWorktrees")}</Text>
                <Scroll class="max-h-[180px]" contentClass="gap-0.5">
                  <Each of={linkedWorktrees()} key={(item) => item.path}>
                    {(item) => (
                      <MenuRow
                        testID={`context-worktree-${testIdPart(item().branch ?? "detached")}`}
                        label={`${t("composer.worktreeChip")} · ${item().branch ?? t("composer.detachedWorktree")} · ${item().path}`}
                        selected={false}
                        disabled={worktreeBlocked() || !item().branch}
                        onPress={() => {
                          if (item().branch) void chooseWorktree(item().path, item().branch!, true);
                        }}
                        class="min-h-10 py-1"
                      >
                        <View class="flex-col flex-1 min-w-0 gap-px">
                          <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                            {item().branch ?? t("composer.detachedWorktree")}
                          </Text>
                          <Text
                            class="text-(--size-caption) font-mono text-subtle"
                            style={{ numberOfLines: 1 }}
                            tooltip={hint(item().path)}
                          >
                            {compactPath(item().path, 34)}
                          </Text>
                        </View>
                      </MenuRow>
                    )}
                  </Each>
                </Scroll>
              </View>
            </If>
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
                <Text
                  testID="context-worktree"
                  class="shrink min-w-0 text-(--size-label) text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {worktreeLabel()}
                </Text>
                <Glyph mark="▾" class="text-subtle" />
              </Chip>
            }
          >
            <View class="flex-col gap-0.5">
              <Text class="px-1.5 pt-0.5 pb-1 text-(--size-caption) text-subtle">{t("composer.worktrees")}</Text>
              <Scroll class="max-h-[240px]" contentClass="gap-0.5">
                <MenuRow
                  testID="context-worktree-main"
                  label={t("composer.mainCheckout")}
                  selected={!worktree() && !pendingIsolate()}
                  disabled={worktreeBlocked()}
                  onPress={() => void chooseMain()}
                >
                  <View class="flex-col flex-1 min-w-0 gap-px">
                    <Text class="text-(--size-label) text-ink">{t("composer.mainCheckout")}</Text>
                    <Text
                      class="text-(--size-caption) font-mono text-subtle"
                      style={{ numberOfLines: 1 }}
                      tooltip={hint(project()?.path ?? "")}
                    >
                      {compactPath(project()?.path ?? "", 34)}
                    </Text>
                  </View>
                </MenuRow>
                <Each of={worktrees().filter((item) => !item.main)} key={(item) => item.path}>
                  {(item) => (
                    <MenuRow
                      testID={`context-worktree-${testIdPart(item().branch ?? "detached")}`}
                      label={item().branch ?? t("composer.detachedWorktree")}
                      selected={worktree()?.path === item().path}
                      disabled={worktreeBlocked() || !item().branch}
                      onPress={() => {
                        if (item().branch) void chooseWorktree(item().path, item().branch!);
                      }}
                      class="min-h-10 py-1"
                    >
                      <View class="flex-col flex-1 min-w-0 gap-px">
                        <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                          {item().branch ?? t("composer.detachedWorktree")}
                        </Text>
                        <Text
                          class="text-(--size-caption) font-mono text-subtle"
                          style={{ numberOfLines: 1 }}
                          tooltip={hint(item().path)}
                        >
                          {compactPath(item().path, 34)}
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
    </View>
  );
}
