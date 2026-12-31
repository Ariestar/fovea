import { Clipboard, computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import type { ContextMenuEvent } from "nsh";
import { DiffView, Editor, TextView } from "nsh/base";
import type { EditorRef, EditorSearchResult } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Glyph, IconButton, Press, hint } from "../atoms";
import { diffFingerprint, editorReviewRange } from "../review";
import { ReviewFeedback } from "./ReviewFeedback";
import { openWorkspaceMenu } from "../ContextMenu";
import { enterMotion, transitionStyle } from "../motion";
import type { FoveaStore } from "../../store";
import type { WorkspaceEntry } from "../../model";
import { Input, ResizablePanel, ResizablePanelGroup, Tree } from "nsh-ui";
import type { TreeItem, TreeRef } from "nsh-ui";

function fileName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/** Workspace file explorer tree with native Editor and revision-guarded saves. */
export function FilesTab(props: { store: FoveaStore; active?: () => boolean }) {
  const store = props.store;
  const listing = () => store.workbench.workspace();
  const file = () => store.workbench.workspaceFile();
  const documents = store.workbench.workspaceDocument;
  const historyPath = (offset: number) => documents.history()[documents.position() + offset];
  const navigate = (offset: number) => {
    const path = historyPath(offset);
    if (!path || guardDirty()) return;
    void store.workbench.openWorkspaceFile(path, documents.position() + offset);
  };
  const treeCollapsed = signal(false);
  const hasDocument = () => file() !== null || store.workbench.workspaceTabs().length > 0;
  const workspace = () => store.agent()?.workspace;
  const expanded = signal<string[]>([]);
  const preview = signal(false);
  const reviewOpen = signal(false);
  const selection = signal<ReturnType<typeof editorReviewRange>>(null);
  const findOpen = signal(false);
  const findQuery = signal("");
  const findResult = signal<EditorSearchResult | null>(null);
  const replaceText = signal("");
  const previewKind = (): "markdown" | "html" | "table" | "json" | null => {
    const path = file()?.path ?? "";
    if (/\.(md|markdown)$/i.test(path)) return "markdown";
    if (/\.html?$/i.test(path)) return "html";
    if (/\.(csv|tsv)$/i.test(path)) return "table";
    if (/\.json$/i.test(path)) return "json";
    return null;
  };
  const jsonPreview = () => {
    const text = file()?.text ?? "";
    try {
      return `\`\`\`json\n${JSON.stringify(JSON.parse(text), null, 2)}\n\`\`\``;
    } catch {
      return `\`\`\`json\n${text}\n\`\`\``;
    }
  };
  const tablePreview = () => {
    const path = file()?.path ?? "";
    const delimiter = /\.tsv$/i.test(path) ? "\t" : ",";
    const lines = (file()?.text ?? "").split(/\r?\n/).slice(0, 200);
    const rows = lines.filter((line) => line.length > 0).map((line) => {
      const cells: string[] = [];
      let cell = "";
      let quoted = false;
      for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        if (char === '"') {
          if (quoted && line[index + 1] === '"') {
            cell += '"';
            index += 1;
          } else {
            quoted = !quoted;
          }
        } else if (char === delimiter && !quoted) {
          cells.push(cell);
          cell = "";
        } else {
          cell += char;
        }
      }
      cells.push(cell);
      return cells;
    });
    if (rows.length === 0) return "";
    const columns = Math.max(...rows.map((row) => row.length));
    const pad = (row: string[]) =>
      Array.from({ length: columns }, (_, index) => (row[index] ?? "").replace(/\|/g, "\\|").replace(/\n/g, " "));
    const [header, ...body] = rows.map(pad);
    return [
      `| ${header.join(" | ")} |`,
      `| ${Array.from({ length: columns }, () => "---").join(" | ")} |`,
      ...body.map((row) => `| ${row.join(" | ")} |`),
    ].join("\n");
  };
  const canPreview = () => previewKind() !== null;
  const editing = () => store.workbench.workspaceEditing();
  const draft = () => store.workbench.workspaceDraft();
  const editorRevision = computed(() => {
    const current = file();
    return current && reviewOpen()
      ? diffFingerprint({ path: current.path, patch: editing() ? draft() : current.text })
      : null;
  });
  const saving = signal(false);
  const creating = signal(false);
  const showNew = signal(false);
  const newName = signal("");
  const renaming = signal(false);
  const renameTo = signal("");
  const deleteArmed = signal(false);
  const searchQuery = signal("");
  const searching = () => searchQuery().trim().length > 0;
  const searchResults = () => {
    const q = searchQuery().trim().toLowerCase();
    if (!q) return [];
    return (store.workbench.workspaceIndex()?.files ?? [])
      .filter((entry) => entry.path.toLowerCase().includes(q))
      .map((entry) => {
        const name = entry.name.toLowerCase();
        const rank =
          name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : 3;
        return { entry, rank };
      })
      .sort((a, b) => a.rank - b.rank || a.entry.path.length - b.entry.path.length)
      .map(({ entry }) => entry)
      .slice(0, 50);
  };
  const searchTruncated = () => searching() && searchResults().length >= 50;
  const dirty = () => store.workbench.workspaceDirty();
  const guardDirty = (): boolean => {
    if (!dirty()) return false;
    store.showNotice(t("workspace.unsavedBlock"));
    return true;
  };
  let editorRef: EditorRef | null = null;
  const openSearchResult = async (path: string, line: number | null = null) => {
    if (guardDirty()) return;
    await store.workbench.revealWorkspaceFile(path);
    store.workbench.workspaceRevealLine.set(line);
    searchQuery.set("");
    store.workbench.clearWorkspaceSearch();
  };
  const editable = () => {
    const open = file();
    return !!open && !open.truncated && !!open.revision;
  };
  const locationPath = () => {
    const path = file()?.path;
    if (!path) return listing()?.path ?? "";
    const slash = path.lastIndexOf("/");
    return slash < 0 ? "" : `/${path.slice(0, slash)}`;
  };
  const buildItems = (path: string): TreeItem[] =>
    store.workbench.workspaceChildren(path).map((entry) => {
      if (entry.kind !== "dir") return { id: entry.path, label: entry.name };
      const loaded = store.workbench.workspaceChildren(entry.path);
      return {
        id: entry.path,
        label: entry.name,
        expandable: true,
        ...(loaded.length > 0 ? { children: buildItems(entry.path) } : {}),
      };
    });
  const treeItems = (): TreeItem[] => {
    store.workbench.workspaceTreeVersion();
    return buildItems("");
  };
  const findEntry = (id: string): WorkspaceEntry | undefined => {
    const slash = id.lastIndexOf("/");
    const parent = slash < 0 ? "" : id.slice(0, slash);
    return store.workbench.workspaceChildren(parent).find((entry) => entry.path === id);
  };
  const changeExpanded = (next: string[]) => {
    const previous = expanded();
    expanded.set(next);
    for (const path of next) {
      if (!previous.includes(path)) void store.workbench.loadWorkspaceChildren(path);
    }
  };
  const openEntry = (id: string) => {
    const entry = findEntry(id);
    if (!entry || entry.kind === "dir") return;
    if (guardDirty()) return;
    void store.workbench.openWorkspaceFile(id);
  };
  const openEntryMenu = (id: string, event: ContextMenuEvent) => {
    const entry = findEntry(id);
    const owner = store.terminalScopeKey();
    if (!entry) return;
    if (entry.kind === "dir") {
      openWorkspaceMenu({
        at: event.pagePosition,
        canEdit: false,
        onOpen: () => {},
        onCopyPath: () => {
          void Clipboard.writeText(id).then(
            () => store.showNotice(t("workspace.pathCopied")),
            () => store.showNotice(t("workspace.copyFailed")),
          );
        },
        onRename: () => {},
        onDelete: () => {},
        onNewFile: () => {
          newName.set(`${id}/`);
          showNew.set(true);
        },
      });
      return;
    }
    const change = store.workbench.gitStatus()?.files.find((item) => item.path === id);
    openWorkspaceMenu({
      at: event.pagePosition,
      canEdit: !dirty(),
      ...(change
        ? {
            stage: {
              staged: change.staged,
              onToggle: () => {
                if (owner !== store.terminalScopeKey()) return;
                if (change.staged) void store.workbench.unstageGitFile(id);
                else void store.workbench.stageGitFile(id);
              },
            },
          }
        : {}),
      onOpen: () => openEntry(id),
      onCopyPath: () => {
        void Clipboard.writeText(id).then(
          () => store.showNotice(t("workspace.pathCopied")),
          () => store.showNotice(t("workspace.copyFailed")),
        );
      },
      onRename: () => {
        void (async () => {
          if (guardDirty()) return;
          if (owner !== store.terminalScopeKey() || !await store.workbench.openWorkspaceFile(id)) return;
          beginRename();
        })();
      },
      onDelete: () => {
        void (async () => {
          if (guardDirty()) return;
          if (owner !== store.terminalScopeKey() || !await store.workbench.openWorkspaceFile(id)) return;
          deleteArmed.set(true);
        })();
      },
    });
  };
  effect(() => {
    store.terminalScopeKey();
    expanded.set([]);
    searchQuery.set("");
    store.workbench.clearWorkspaceSearch();
  });
  effect(() => {
    const open = file();
    renaming.set(false);
    renameTo.set(open?.path ?? "");
    deleteArmed.set(false);
    preview.set(false);
    reviewOpen.set(false);
    selection.set(null);
    if (!open) return;
    const parts = open.path.split("/");
    let current = "";
    const ancestors: string[] = [];
    for (let index = 0; index < parts.length - 1; index += 1) {
      current = current ? `${current}/${parts[index]}` : parts[index];
      ancestors.push(current);
    }
    if (ancestors.length > 0) {
      expanded.update((list) => {
        const merged = [...list];
        for (const dir of ancestors) if (!merged.includes(dir)) merged.push(dir);
        return merged;
      });
    }
  });
  effect(() => {
    const line = store.workbench.workspaceRevealLine();
    const path = file()?.path;
    if (line === null || !path) return;
    const timer = setTimeout(() => {
      editorRef?.scrollToLine(line);
      store.workbench.workspaceRevealLine.set(null);
    }, 60) as unknown as ReturnType<typeof setTimeout>;
    return () => clearTimeout(timer);
  });
  const beginEdit = () => store.workbench.beginWorkspaceEdit();
  const cancelEdit = () => store.workbench.cancelWorkspaceEdit();
  const save = async () => {
    if (saving()) return;
    saving.set(true);
    const ok = await store.workbench.saveWorkspaceFile();
    saving.set(false);
  };
  const beginRename = () => {
    if (guardDirty()) return;
    renameTo.set(file()?.path ?? "");
    deleteArmed.set(false);
    store.workbench.cancelWorkspaceEdit();
    renaming.set(true);
  };
  const commitRename = async () => {
    const open = file();
    let next = renameTo().trim();
    if (!open || !next || saving()) return;
    const slash = open.path.lastIndexOf("/");
    if (slash >= 0 && !next.includes("/")) {
      next = `${open.path.slice(0, slash)}/${next}`;
    }
    saving.set(true);
    const ok = await store.workbench.renameWorkspaceFile(open.path, next);
    saving.set(false);
    if (ok) renaming.set(false);
  };
  const askDelete = async () => {
    const open = file();
    if (!open || saving() || guardDirty()) return;
    if (!deleteArmed()) {
      deleteArmed.set(true);
      return;
    }
    saving.set(true);
    const ok = await store.workbench.deleteWorkspaceFile(open.path);
    saving.set(false);
    if (ok) deleteArmed.set(false);
  };
  const isActive = () => props.active?.() !== false;
  keymap.bind(
    "mod+f",
    () => {
      if (isActive() && file()) findOpen.set(true);
    },
    { when: "always" },
  );
  keymap.bind(
    "mod+s",
    () => {
      if (isActive() && dirty()) void save();
    },
    { when: "always" },
  );
  const createFile = async () => {
    const name = newName().trim();
    if (!name || creating() || guardDirty()) return;
    const openPath = file()?.path;
    const slash = openPath?.lastIndexOf("/") ?? -1;
    const base = openPath && slash >= 0 ? openPath.slice(0, slash + 1) : "";
    const target = name.includes("/") ? name : `${base}${name}`;
    creating.set(true);
    const ok = await store.workbench.createWorkspaceFile(target);
    creating.set(false);
    if (ok) {
      newName.set("");
      showNew.set(false);
    }
  };
  const motion = enterMotion("rise", "fast");
  const treeRowClass =
    "min-h-[28px] px-[6px] rounded-(--radius-control) group selected:bg-sidebar-accent aria-expanded:text-ink focus:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring";
  const treeRef: { current: TreeRef | null } = { current: null };
  effect(() => {
    const path = file()?.path;
    if (!path) treeCollapsed.set(false);
    else if (!treeCollapsed()) treeRef.current?.revealItem(path);
  });
  return (
    <ResizablePanelGroup
      axis="vertical"
      class="flex-1 min-h-0"
      style={motion.style}
      handleAccessibilityLabel={t("workspace.resizeExplorer")}
    >
      <If when={!treeCollapsed()}>
      <ResizablePanel
        preferredSize={hasDocument() ? store.workspaceTreeHeight() : null}
        minSize={120}
        maxSize={hasDocument() ? 460 : null}
        onResize={({ size }) => store.setWorkspaceTreeHeight(size)}
      >
        <View class="h-full min-h-0 flex-col gap-[8px] px-(--space-panel) pt-(--space-panel) pb-[6px]">
          <View class="flex-row items-center gap-[6px]">
            <Glyph mark="folder" />
            <Text class="flex-1 min-w-0 text-(--size-label) font-semibold text-ink" style={{ numberOfLines: 1 }}>
              {workspace()?.name ?? t("workspace.tabFiles")}
            </Text>
            <Text testID="workspace-path" class="min-w-0 max-w-[42%] text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
              {locationPath()}
            </Text>
            <Press
              testID="workspace-new-file"
              label={t("workspace.newFile")}
              tooltip={hint(t("workspace.newFile"))}
              expanded={showNew()}
              disclosure
              onPress={() => showNew.set(!showNew())}
              class="h-[26px] px-[7px]"
            >
              <Glyph mark="＋" />
            </Press>
            <Press
              testID="workspace-diagnostics-refresh"
              label={t("workspace.diagnostics")}
              tooltip={hint(t("workspace.diagnostics"))}
              onPress={() => void store.workbench.loadWorkspaceDiagnostics()}
              class="h-[26px] px-[7px]"
            >
              <Glyph mark="diagnostics" />
            </Press>
            <Press
              testID="workspace-refresh"
              label={t("workspace.refreshFiles")}
              tooltip={hint(t("workspace.refreshFiles"))}
              onPress={() => void store.workbench.refreshWorkspace()}
              class="h-[26px] px-[7px]"
            >
              <Glyph mark="refresh" />
            </Press>
          </View>
          <If when={store.workbench.workspaceDiagnostics().length > 0}>
            <View testID="workspace-diagnostics" class="flex-col gap-[2px] rounded-(--radius-control) border border-rule-soft bg-surface px-[8px] py-[6px]">
              <Text class="text-(--size-caption) font-medium text-subtle">
                {t("workspace.diagnostics")} · {store.workbench.workspaceDiagnostics().length}
              </Text>
              <Each of={store.workbench.workspaceDiagnostics().slice(0, 5)} key={(item) => `${item.path}:${item.line}:${item.column}:${item.message}`}>
                {(item) => (
                  <Text
                    testID={`workspace-diagnostic-${item().line}`}
                    class={`text-(--size-caption) leading-[1.4] ${item().severity === "error" ? "text-danger" : "text-warn"}`}
                    style={{ numberOfLines: 1 }}
                  >
                    {item().path.split("/").pop()}:{item().line + 1} · {item().message}
                  </Text>
                )}
              </Each>
            </View>
          </If>
          <If when={showNew()}>
            <View class="flex-col gap-[6px] rounded-(--radius-inner) border border-rule-soft bg-surface p-[8px]">
              <Input
                testID="workspace-new-file-input"
                accessibilityLabel={t("workspace.newFile")}
                value={newName()}
                onChange={(event) => newName.set(event.value)}
                placeholder={t("workspace.newFilePlaceholder")}
                autoCapitalize="none"
                autoCorrect={false}
                class="w-full"
              />
              <View class="flex-row items-center gap-[6px]">
                <Press primary
                  testID="workspace-new-file-create"
                  label={t("workspace.createFile")}
                  disabled={!newName().trim() || creating()}
                  onPress={() => void createFile()}
                  class="h-[28px] px-[10px]"
                >
                  <Text class="text-(--size-caption) text-background font-medium">
                    {creating() ? t("workspace.creating") : t("common.create")}
                  </Text>
                </Press>
                <Press
                  testID="workspace-new-file-cancel"
                  label={t("workspace.cancelCreate")}
                  onPress={() => { showNew.set(false); newName.set(""); }}
                  class="h-[28px] px-[8px]"
                >
                  <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
                </Press>
              </View>
            </View>
          </If>
          <If when={store.workbench.workspaceError()}>
            <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
              {store.workbench.workspaceError() ?? ""}
            </Text>
          </If>
          <View
            class="flex-row items-center gap-[6px] h-[32px] px-[8px] rounded-(--radius-control) border border-rule bg-card focus-within:border-ring"
            style={transitionStyle("border-color", "fast")}
          >
            <Glyph mark="⌕" />
            <Input
              testID="workspace-file-search"
              accessibilityLabel={t("workspace.searchFiles")}
              variant="unstyled"
              value={searchQuery()}
              onChange={(event) => {
                searchQuery.set(event.value);
                if (event.value.trim()) void store.workbench.loadWorkspaceIndex();
                store.workbench.clearWorkspaceSearch();
              }}
              onSubmit={(event) => void store.workbench.searchWorkspaceContent(event.value)}
              placeholder={t("workspace.searchPlaceholder")}
              autoCapitalize="none"
              autoCorrect={false}
              class="flex-1 min-w-0 self-stretch bg-transparent text-(--size-label) text-ink placeholder:text-subtle caret-ink"
            />
            <If when={searching()}>
              <Press
                testID="workspace-file-search-clear"
                label={t("workspace.clearSearch")}
                onPress={() => {
                  searchQuery.set("");
                  store.workbench.clearWorkspaceSearch();
                }}
                class="w-[22px] h-[22px] shrink-0"
              >
                <Glyph mark="×" />
              </Press>
            </If>
          </View>
          <If
            when={searching()}
            else={
              <If
                when={listing()}
                else={
                  <Text class="px-[4px] py-[8px] text-(--size-caption) text-subtle">
                    {store.agent() ? t("workspace.readingFiles") : t("composer.noAgent")}
                  </Text>
                }
              >
                <Tree
                  ref={(node) => { treeRef.current = node; }}
                  class="flex-1 min-h-0"
                  accessibilityLabel={t("workspace.explorer")}
                  items={treeItems()}
                  expanded={expanded()}
                  selected={file()?.path ?? null}
                  listClass="p-[2px]"
                  itemClass={treeRowClass}
                  onExpandedChange={({ expanded: next }) => changeExpanded(next)}
                  onSelectedChange={({ selected }) => openEntry(selected)}
                  onAction={({ id }) => openEntry(id)}
                  renderItem={(entry) => (
                    <View
                      testID={`workspace-entry-${entry.id}`}
                      onContextMenu={(event) => openEntryMenu(entry.id, event)}
                      class="flex-row items-center gap-[6px] w-full flex-1 min-w-0"
                    >
                      <Glyph
                        mark={entry.folder ? "folder" : "file"}
                        class={`shrink-0 ${entry.id === file()?.path ? "text-ink" : "text-subtle"}`}
                      />
                      <Text
                        class={`flex-1 min-w-0 text-(--size-label) ${entry.id === file()?.path ? "font-medium text-ink" : "text-muted-foreground"}`}
                        style={{ numberOfLines: 1 }}
                      >
                        {entry.label}
                      </Text>
                      <If when={entry.folder && store.workbench.gitStatus()?.files.some((change) => change.path.startsWith(`${entry.id}/`))}>
                        <View class="w-[5px] h-[5px] shrink-0 rounded-full bg-warn" />
                      </If>
                      <If when={!entry.folder && store.workbench.gitStatus()?.files.find((change) => change.path === entry.id)}>
                        <Text class="shrink-0 text-(--size-caption) font-mono text-warn">
                          {(store.workbench.gitStatus()?.files.find((change) => change.path === entry.id)?.status ?? "").trim() || "M"}
                        </Text>
                      </If>
                    </View>
                  )}
                  empty={
                    <Text class="px-[8px] py-[10px] text-(--size-caption) text-subtle">
                      {t("workspace.emptyDir")}
                    </Text>
                  }
                />
              </If>
            }
          >
            <Scroll class="flex-1 min-h-0" contentClass="pb-[4px]">
              <View
                testID="workspace-search-results"
                class="flex-col gap-[1px] rounded-(--radius-control) border border-rule-soft bg-card p-[4px]"
              >
                <If
                  when={
                    searchResults().length === 0 &&
                    !store.workbench.workspaceSearch() &&
                    !store.workbench.workspaceSearching()
                  }
                >
                  <Text class="px-[8px] py-[10px] text-(--size-caption) text-subtle">
                    {t("workspace.noFileMatches")}
                  </Text>
                </If>
                <Each of={searchResults()} key={(entry) => entry.path}>
                  {(entry) => (
                    <Press
                      testID={`workspace-search-result-${entry().path}`}
                      label={t("workspace.openSearchResult", { path: entry().path })}
                      onPress={() => void openSearchResult(entry().path)}
                      class="min-h-[34px] px-[7px] justify-start gap-[8px] rounded-(--radius-control) hover:bg-hover/50"
                      style={transitionStyle("background-color", "fast")}
                    >
                      <Glyph mark="file" />
                      <View class="flex-1 min-w-0 flex-col">
                        <Text class="text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                          {entry().name}
                        </Text>
                        <Text
                          class="text-(--size-caption) font-mono text-subtle"
                          style={{ numberOfLines: 1 }}
                        >
                          {entry().path}
                        </Text>
                      </View>
                    </Press>
                  )}
                </Each>
                <If when={searchTruncated()}>
                  <Text class="px-[8px] py-[6px] text-(--size-caption) text-subtle">
                    50
                  </Text>
                </If>
                <If when={store.workbench.workspaceIndex()?.nextOffset != null}>
                  <Press
                    testID="workspace-search-more"
                    label={t("workspace.moreFiles")}
                    onPress={() => void store.workbench.loadWorkspaceIndex(true)}
                    class="h-[32px] px-[8px] mt-[4px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.moreFiles")}</Text>
                  </Press>
                </If>
                <If when={store.workbench.workspaceSearching()}>
                  <Text
                    testID="workspace-content-searching"
                    class="px-[8px] py-[8px] text-(--size-caption) text-subtle"
                  >
                    {t("workspace.searchingContent")}
                  </Text>
                </If>
                <If when={store.workbench.workspaceSearch()}>
                  <View
                    testID="workspace-content-results"
                    class="flex-col gap-[1px] border-t border-rule-soft pt-[6px]"
                  >
                    <View class="flex-row items-center gap-[6px] px-[6px] py-[4px]">
                      <Text class="flex-1 text-(--size-caption) font-medium text-subtle">
                        {t("workspace.contentMatches", { count: store.workbench.workspaceSearch()?.results.length ?? 0 })}
                      </Text>
                      <Press
                        testID="workspace-content-clear"
                        label={t("workspace.clearContentSearch")}
                        onPress={() => store.workbench.clearWorkspaceSearch()}
                        class="h-[28px] px-[8px]"
                      >
                        <Text class="text-(--size-caption) text-muted-foreground">{t("common.clear")}</Text>
                      </Press>
                    </View>
                    <If when={(store.workbench.workspaceSearch()?.results.length ?? 0) === 0}>
                      <Text class="px-[6px] py-[8px] text-(--size-caption) text-subtle">
                        {t("workspace.noContentMatches")}
                      </Text>
                    </If>
                    <Each
                      of={store.workbench.workspaceSearch()?.results ?? []}
                      key={(result) => `${result.path}:${result.line}:${result.text}`}
                    >
                      {(result) => (
                        <Press
                          testID={`workspace-content-result-${result().path}-${result().line}`}
                          label={t("workspace.openContentMatch", { path: result().path, line: result().line })}
                          onPress={() => void openSearchResult(result().path, Math.max(0, result().line - 1))}
                          class="flex-col items-start gap-[2px] px-[7px] py-[6px] rounded-(--radius-control) hover:bg-hover/50"
                          style={transitionStyle("background-color", "fast")}
                        >
                          <Text
                            class="text-(--size-caption) font-mono text-subtle"
                            style={{ numberOfLines: 1 }}
                          >
                            {result().path}:{result().line}
                          </Text>
                          <Text
                            class="text-(--size-label) text-ink"
                            style={{ numberOfLines: 2 }}
                          >
                            {result().text}
                          </Text>
                        </Press>
                      )}
                    </Each>
                    <If when={store.workbench.workspaceSearch()?.truncated}>
                      <Text class="px-[8px] py-[6px] text-(--size-caption) text-subtle">
                        {t("workspace.truncated")}
                      </Text>
                    </If>
                  </View>
                </If>
              </View>
            </Scroll>
          </If>
        </View>
      </ResizablePanel>
      </If>
      <If when={hasDocument()}>
      <ResizablePanel minSize={144}>
        <View class="h-full min-h-0 flex-col px-(--space-panel) pt-[8px] pb-(--space-panel)">
          <If when={!file() || store.workbench.workspaceTabs().length > 1}>
            <Scroll horizontal testID="workspace-tabs" class="h-[36px] shrink-0" contentClass="flex-row items-start gap-[4px]">
              <Each of={store.workbench.workspaceTabs()} key={(path) => path}>
                {(path, index) => (
                  <View
                    dragValue={path()}
                    canDrop={(value) => typeof value === "string" && documents.tabs().includes(value) && documents.pinned().has(value) === documents.pinned().has(path())}
                    onDrop={({ value }) => { if (typeof value === "string") documents.moveTab(value, path()); }}
                    captureKeys={["alt+left", "alt+right"]}
                    onKeyDown={({ key, modifiers }) => {
                      if (!modifiers.alt || (key !== "ArrowLeft" && key !== "ArrowRight")) return;
                      const target = documents.tabs()[index() + (key === "ArrowLeft" ? -1 : 1)];
                      if (target) documents.moveTab(path(), target);
                    }}
                    class={`shrink-0 max-w-[160px] flex-row items-center rounded-(--radius-control) border ${
                      path() === file()?.path
                        ? "border-rule bg-card"
                        : "border-transparent"
                    }`}
                  >
                    <Press
                      testID={`workspace-tab-${path()}`}
                      selected={path() === file()?.path}
                      label={t("workspace.viewFile", { name: path() })}
                      tooltip={hint(path())}
                      onPress={() => {
                        if (path() === file()?.path || guardDirty()) return;
                        void store.workbench.openWorkspaceFile(path());
                      }}
                      class="h-[28px] shrink min-w-0 px-[7px] gap-[5px] justify-start"
                    >
                      <Text
                        class={`min-w-0 truncate text-(--size-caption) ${
                          path() === file()?.path ? "text-ink" : "text-muted-foreground"
                        }`}
                        style={{ numberOfLines: 1 }}
                      >
                        {fileName(path())}
                      </Text>
                    </Press>
                    <If when={documents.pinned().has(path())}><Glyph mark="bookmark" /></If>
                    <If when={path() === file()?.path && dirty()}>
                      <View class="w-[5px] h-[5px] shrink-0 rounded-full bg-warn" />
                    </If>
                    <Press
                      testID={`workspace-tab-close-${path()}`}
                      label={t("workspace.closeTab")}
                      onPress={() => {
                        if (path() === file()?.path && guardDirty()) return;
                        void store.workbench.closeWorkspaceTab(path());
                      }}
                      class="w-[22px] h-[22px] shrink-0"
                    >
                      <Glyph mark="×" />
                    </Press>
                  </View>
                )}
              </Each>
            </Scroll>
          </If>
          <If when={file()}>
            <View class="flex-1 min-h-0 flex-col rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden">
              <If when={store.workbench.workspaceConflict()}>
                <View testID="workspace-conflict" class="shrink-0 flex-col gap-[6px] px-[8px] py-[7px] border-b border-warn/40 bg-warn/10">
                  <Text class="text-(--size-caption) text-ink">{t("workspace.conflictTitle")}</Text>
                  <View class="h-[140px] rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden">
                    <DiffView
                      oldValue={store.workbench.workspaceConflict()?.disk.text ?? ""}
                      newValue={store.workbench.workspaceConflict()?.localText ?? ""}
                      layout="unified"
                      fontSize={11}
                      lineHeight={17}
                    />
                  </View>
                  <View class="flex-row items-center gap-[6px]">
                    <Press
                      testID="workspace-conflict-disk"
                      label={t("workspace.conflictUseDisk")}
                      onPress={() => store.workbench.resolveWorkspaceConflictUseDisk()}
                      class="h-[26px] px-[8px] rounded-(--radius-control) border border-rule-soft bg-card"
                    >
                      <Text class="text-(--size-caption) text-ink">{t("workspace.conflictUseDisk")}</Text>
                    </Press>
                    <Press primary
                      testID="workspace-conflict-local"
                      label={t("workspace.conflictKeepLocal")}
                      onPress={() => void store.workbench.resolveWorkspaceConflictKeepLocal()}
                      class="h-[26px] px-[8px] rounded-(--radius-control)"
                    >
                      <Text class="text-(--size-caption) text-background font-medium">{t("workspace.conflictKeepLocal")}</Text>
                    </Press>
                  </View>
                </View>
              </If>
              <View class="shrink-0 border-b border-rule-soft px-[8px] py-[5px] gap-[4px]">
                <View class="flex-row items-center gap-[6px]">
                  <If when={documents.history().length > 1}>
                    <IconButton small testID="file-back" mark="←" label={t("common.back")} disabled={!historyPath(-1)} onPress={() => navigate(-1)} />
                    <IconButton small testID="file-forward" mark="forward" label={t("files.forward")} disabled={!historyPath(1)} onPress={() => navigate(1)} />
                  </If>
                  <IconButton small testID="workspace-toggle-tree" mark="folder" selected={!treeCollapsed()}
                    label={treeCollapsed() ? t("workspace.showTree") : t("workspace.hideTree")}
                    onPress={() => treeCollapsed.set(!treeCollapsed())} />
                  <Text
                    testID="workspace-file-path"
                    class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
                    style={{ numberOfLines: 1 }}
                  >
                    {file()?.path ?? ""}
                  </Text>
                  <If when={dirty()}>
                    <Badge text={t("workspace.unsaved")} tone="warn" />
                  </If>
                  <If when={file()?.truncated}>
                    <Badge text={t("workspace.contentTruncated")} tone="warn" />
                  </If>
                  <IconButton small testID="file-pin" mark="bookmark" selected={documents.pinned().has(file()?.path ?? "")}
                    label={documents.pinned().has(file()?.path ?? "") ? t("files.unpin") : t("files.pin")}
                    onPress={() => { const path = file()?.path; if (path) documents.togglePin(path); }} />
                  <If when={store.workbench.workspaceTabs().length === 1}>
                    <IconButton small mark="×" testID={`workspace-tab-close-${file()?.path}`}
                      label={t("workspace.closeTab")} onPress={() => {
                        const path = file()?.path;
                        if (path && !guardDirty()) void store.workbench.closeWorkspaceTab(path);
                      }} />
                  </If>
                </View>
                <View class="flex-row items-center gap-[2px] flex-wrap">
                  <If when={deleteArmed()}>
                    <Press
                      testID="workspace-delete"
                      label={t("workspace.confirmDeleteFile")}
                      disabled={saving()}
                      onPress={() => void askDelete()}
                      class="h-[28px] px-[8px]"
                    >
                      <Text class="text-(--size-caption) text-danger">
                        {t("workspace.confirmDelete")}
                      </Text>
                    </Press>
                    <Press
                      testID="workspace-delete-cancel"
                      label={t("workspace.cancelDelete")}
                      onPress={() => deleteArmed.set(false)}
                      class="h-[28px] px-[8px]"
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
                    </Press>
                  </If>
                  <If when={!editing() && !renaming() && !deleteArmed()}>
                    <IconButton small mark="⧉" testID="workspace-copy-path" label={t("workspace.copyPath")}
                      onPress={() => {
                        void Clipboard.writeText(file()?.path ?? "").then(
                          () => store.showNotice(t("workspace.pathCopied")),
                          () => store.showNotice(t("workspace.copyFailed")),
                        );
                      }}
                    />
                    <IconButton small mark="pencil" testID="workspace-rename" label={t("workspace.renameFile")} onPress={beginRename} />
                    <IconButton small mark="trash" testID="workspace-delete" label={t("workspace.deleteFile")} disabled={saving()} onPress={() => void askDelete()} />
                  </If>
                  <If when={file() && !renaming() && !deleteArmed()}>
                    <If when={!preview()}>
                      <IconButton small mark="message" testID="editor-review-toggle" label={t("workspace.reviewNote")}
                        selected={reviewOpen()} onPress={() => reviewOpen.set(!reviewOpen())} />
                    </If>
                    <IconButton small mark="⌕" testID="workspace-find-toggle" label={t("workspace.find")} selected={findOpen()} onPress={() => findOpen.set(!findOpen())} />
                  </If>
                  <View class="flex-1" />
                  <If when={canPreview() && !renaming() && !deleteArmed()}>
                    <Press
                      testID="workspace-preview-toggle"
                      label={preview() ? t("workspace.showSource") : t("workspace.showPreview")}
                      onPress={() => preview.set(!preview())}
                      class="h-[28px] px-[8px]"
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {preview() ? t("workspace.showSource") : t("workspace.showPreview")}
                      </Text>
                    </Press>
                  </If>
                  <If when={editable() && !deleteArmed()}>
                    <If
                      when={editing()}
                      else={
                        <Press
                          testID="workspace-edit"
                          label={t("workspace.editFile")}
                          onPress={beginEdit}
                          class="h-[28px] px-[8px] bg-surface"
                        >
                          <Text class="text-(--size-caption) text-muted-foreground">{t("common.edit")}</Text>
                        </Press>
                      }
                    >
                      <Press
                        testID="workspace-cancel"
                        label={t("workspace.cancelEdit")}
                        disabled={saving()}
                        onPress={cancelEdit}
                        class="h-[28px] px-[8px]"
                      >
                        <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
                      </Press>
                      <Press
                        testID="workspace-save"
                        label={t("workspace.saveFile")}
                        disabled={saving()}
                        onPress={() => void save()}
                        class="h-[28px] px-[8px]"
                      >
                        <Text class="text-(--size-caption) text-ink">
                          {saving() ? t("workspace.saving") : t("common.save")}
                        </Text>
                      </Press>
                    </If>
                  </If>
                </View>
              </View>
              <If when={renaming()}>
                <View class="shrink-0 flex-row items-center gap-[6px] px-[8px] py-[6px] border-b border-rule-soft bg-surface">
                  <Input
                    testID="workspace-rename-input"
                    accessibilityLabel={t("workspace.renameFile")}
                    value={renameTo()}
                    onChange={(event) => renameTo.set(event.value)}
                    onSubmit={() => void commitRename()}
                    autoCapitalize="none"
                    autoCorrect={false}
                    size="sm"
                    class="flex-1 min-w-0 font-mono"
                  />
                  <Press
                    testID="workspace-rename-save"
                    label={t("common.save")}
                    disabled={!renameTo().trim() || saving()}
                    onPress={() => void commitRename()}
                    class="h-[26px] px-[7px]"
                  >
                    <Text class="text-(--size-caption) text-ink">{t("common.save")}</Text>
                  </Press>
                  <Press
                    testID="workspace-rename-cancel"
                    label={t("workspace.cancelRename")}
                    onPress={() => renaming.set(false)}
                    class="h-[26px] px-[7px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">{t("common.cancel")}</Text>
                  </Press>
                </View>
              </If>
              <If when={findOpen() && !preview()}>
                <View testID="workspace-find-bar" class="shrink-0 flex-row items-center gap-[6px] px-[8px] py-[5px] border-b border-rule-soft bg-surface">
                  <Input
                    testID="workspace-find-input"
                    accessibilityLabel={t("workspace.find")}
                    value={findQuery()}
                    onChange={(event) => findQuery.set(event.value)}
                    placeholder={t("workspace.find")}
                    autoFocus
                    autoCapitalize="none"
                    autoCorrect={false}
                    size="sm"
                    class="flex-1 min-w-0"
                  />
                  <Text class="shrink-0 text-(--size-caption) font-mono text-subtle">
                    {findQuery().trim()
                      ? findResult()
                        ? `${(findResult()?.current ?? 0) + 1}/${findResult()?.count ?? 0}`
                        : `0/${findResult()?.count ?? 0}`
                      : ""}
                  </Text>
                  <Press
                    testID="workspace-find-prev"
                    label={t("workspace.findPrevious")}
                    disabled={!findQuery().trim()}
                    onPress={() => editorRef?.run("findPrevious")}
                    class="h-[28px] px-[8px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">↑</Text>
                  </Press>
                  <Press
                    testID="workspace-find-next"
                    label={t("workspace.findNext")}
                    disabled={!findQuery().trim()}
                    onPress={() => editorRef?.run("findNext")}
                    class="h-[28px] px-[8px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">↓</Text>
                  </Press>
                  <If when={editing()}>
                    <Input
                      testID="workspace-replace-input"
                      accessibilityLabel={t("workspace.replace")}
                      value={replaceText()}
                      onChange={(event) => replaceText.set(event.value)}
                      placeholder={t("workspace.replace")}
                      autoCapitalize="none"
                      autoCorrect={false}
                      size="sm"
                      class="w-[90px] shrink-0"
                    />
                    <Press
                      testID="workspace-replace-all"
                      label={t("workspace.replaceAll")}
                      disabled={!findQuery().trim()}
                      onPress={() => void editorRef?.replaceAll(replaceText())}
                      class="h-[28px] px-[8px]"
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">{t("workspace.replaceAll")}</Text>
                    </Press>
                  </If>
                  <Press
                    testID="workspace-find-close"
                    label={t("common.close")}
                    onPress={() => { findOpen.set(false); findQuery.set(""); findResult.set(null); }}
                    class="w-[24px] h-[24px]"
                  >
                    <Glyph mark="×" />
                  </Press>
                </View>
              </If>
              <If
                when={preview() && canPreview() && !editing()}
                else={
                  <View testID="workspace-file-editor" class="flex-1 min-h-0 flex-col">
                    <Editor
                      ref={(node) => { editorRef = node; }}
                      class="w-full flex-1 min-h-0"
                      value={editing() ? draft() : (file()?.text ?? "")}
                      readOnly={!editing()}
                      onChange={(event) => store.workbench.setWorkspaceDraft(event.value)}
                      lineNumbers
                      language={fileName(file()?.path ?? "")}
                      search={findQuery().trim() ? { query: findQuery() } : null}
                      onSearchChange={(event) => findResult.set(event.result)}
                      onSelectionChange={(event) => selection.set(editorReviewRange(event.selections[0]))}
                      fontSize={12}
                      lineHeight={18}
                    />
                    <If when={reviewOpen()}>
                      <Scroll testID="editor-review-panel" class="h-[168px] shrink-0 border-t border-rule-soft"
                        contentClass="flex-col gap-[6px] p-[8px]">
                        <Text testID="editor-review-range" class="text-(--size-caption) text-subtle">
                          {selection()
                            ? `L${(selection()?.start ?? 0) + 1}${selection()?.end === selection()?.start ? "" : `-${(selection()?.end ?? 0) + 1}`}`
                            : t("workspace.fileLevel")}
                        </Text>
                        <ReviewFeedback store={store} prefix="editor"
                          range={() => {
                            const range = selection();
                            return range ? { ...range, side: "new" } : null;
                          }}
                          target={() => ({ path: file()?.path ?? null, source: "editor", revision: editorRevision() })} />
                      </Scroll>
                    </If>
                  </View>
                }
              >
                <Scroll testID="workspace-document-preview" class="flex-1 min-h-0" contentClass="p-[16px]">
                  <TextView
                    markdown={
                      previewKind() === "markdown"
                        ? (file()?.text ?? "")
                        : previewKind() === "table"
                          ? tablePreview()
                          : previewKind() === "json"
                            ? jsonPreview()
                            : null
                    }
                    html={previewKind() === "html" ? (file()?.text ?? "") : null}
                    selectable
                  />
                </Scroll>
              </If>
            </View>
          </If>
        </View>
      </ResizablePanel>
      </If>
    </ResizablePanelGroup>
  );
}
