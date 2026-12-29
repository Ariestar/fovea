import { effect, Scroll, signal, Text, View } from "nsh";
import { DiffView, Editor } from "nsh/base";
import { Badge, Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import type { FoveaStore } from "../store";

function fileName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/** Workspace file browser with a native Editor and revision-guarded saves. */
export function FilesTab(props: { store: FoveaStore }) {
  const store = props.store;
  const listing = () => store.workspace();
  const file = () => store.workspaceFile();
  const workspace = () => store.agent()?.workspace;
  const editing = signal(false);
  const draft = signal("");
  const saving = signal(false);
  const editable = () => {
    const open = file();
    return !!open && !open.truncated && !!open.revision;
  };
  effect(() => {
    const open = file();
    draft.set(open?.text ?? "");
    editing.set(false);
  });
  const beginEdit = () => {
    draft.set(file()?.text ?? "");
    editing.set(true);
  };
  const cancelEdit = () => {
    draft.set(file()?.text ?? "");
    editing.set(false);
  };
  const save = async () => {
    if (saving()) return;
    saving.set(true);
    const ok = await store.saveWorkspaceFile(draft());
    saving.set(false);
    if (ok) editing.set(false);
  };
  const up = () => {
    const current = listing()?.path ?? "";
    if (!current) return;
    const slash = current.lastIndexOf("/");
    void store.loadWorkspaceDir(slash < 0 ? "" : current.slice(0, slash));
  };
  return (
    <Scroll class="flex-1" contentClass="px-(--space-panel) py-(--space-panel)" scrollbar>
      <View class="flex-col gap-[10px]">
        <View class="flex-row items-center gap-[6px]">
          <Glyph mark="◇" />
          <Text class="flex-1 min-w-0 text-(--size-label) font-semibold text-ink" style={{ numberOfLines: 1 }}>
            {workspace()?.name ?? "Files"}
          </Text>
          <Press
            testID="workspace-refresh"
            label="刷新工作区"
            onPress={() => void store.refreshWorkspace()}
            class="h-[26px] px-[7px]"
          >
            <Glyph mark="◷" />
          </Press>
        </View>
        <If when={workspace()?.path}>
          <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
            {workspace()?.path}
          </Text>
        </If>
        <If when={store.workspaceError()}>
          <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
            {store.workspaceError() ?? ""}
          </Text>
        </If>
        <If
          when={listing()}
          else={
            <Text class="text-(--size-caption) text-subtle">
              {store.agent() ? "正在读取工作区…" : "选择 Agent 后查看其工作区文件。"}
            </Text>
          }
        >
          <View class="flex-row items-center gap-[6px]">
            <If when={listing()?.path}>
              <Press
                testID="workspace-up"
                label="返回上级目录"
                onPress={up}
                class="h-[26px] px-[7px]"
              >
                <Text class="text-(--size-label) text-muted-foreground">↑</Text>
              </Press>
            </If>
            <Text
              testID="workspace-path"
              class="flex-1 min-w-0 text-(--size-label) font-mono text-ink"
              style={{ numberOfLines: 1 }}
            >
              /{listing()?.path ?? ""}
            </Text>
            <If when={listing()?.truncated}>
              <Badge text="前 1000 项" />
            </If>
          </View>

          <View class="flex-col gap-[1px] rounded-(--radius-control) border border-rule-soft bg-card p-[4px]">
            <Each of={listing()?.entries ?? []} key={(entry) => entry.path}>
              {(entry) => (
                <Press
                  testID={`workspace-entry-${entry().path}`}
                  label={`${entry().kind === "dir" ? "打开目录" : "查看文件"} ${entry().name}`}
                  onPress={() => {
                    if (entry().kind === "dir") void store.loadWorkspaceDir(entry().path);
                    else void store.openWorkspaceFile(entry().path);
                  }}
                  class="min-h-[32px] px-[7px] justify-start gap-[8px]"
                  style={transitionStyle("background-color", "fast")}
                >
                  <Glyph mark={entry().kind === "dir" ? "›" : "◇"} />
                  <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                    {entry().name}
                  </Text>
                  <If when={entry().kind === "dir"}>
                    <Text class="text-(--size-caption) text-subtle">dir</Text>
                  </If>
                </Press>
              )}
            </Each>
            <If when={(listing()?.entries.length ?? 0) === 0}>
              <Text class="px-[8px] py-[10px] text-(--size-caption) text-subtle">空目录</Text>
            </If>
          </View>

          <If when={file()}>
            <View class="flex-col rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden">
              <View class="flex-row items-center gap-[6px] px-[8px] py-[6px] border-b border-rule-soft">
                <Text
                  testID="workspace-file-path"
                  class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
                  style={{ numberOfLines: 1 }}
                >
                  {file()?.path ?? ""}
                </Text>
                <If when={file()?.truncated}>
                  <Badge text="内容已截断" tone="warn" />
                </If>
                <If when={editable()}>
                  <If
                    when={editing()}
                    else={
                      <Press
                        testID="workspace-edit"
                        label="编辑当前文件"
                        onPress={beginEdit}
                        class="h-[24px] px-[6px]"
                      >
                        <Text class="text-(--size-caption) text-muted-foreground">编辑</Text>
                      </Press>
                    }
                  >
                    <Press
                      testID="workspace-cancel"
                      label="取消编辑"
                      disabled={saving()}
                      onPress={cancelEdit}
                      class="h-[24px] px-[6px]"
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">取消</Text>
                    </Press>
                    <Press
                      testID="workspace-save"
                      label="保存文件"
                      disabled={saving()}
                      onPress={() => void save()}
                      class="h-[24px] px-[6px]"
                    >
                      <Text class="text-(--size-caption) text-ink">
                        {saving() ? "保存中" : "保存"}
                      </Text>
                    </Press>
                  </If>
                </If>
              </View>
              <View testID="workspace-file-editor" style={{ height: 320 }}>
                <Editor
                  value={editing() ? draft() : (file()?.text ?? "")}
                  readOnly={!editing()}
                  onChange={(event) => {
                    if (editing()) draft.set(event.value);
                  }}
                  lineNumbers
                  language={fileName(file()?.path ?? "")}
                  fontSize={12}
                  lineHeight={1.6}
                />
              </View>
            </View>
          </If>
        </If>
      </View>
    </Scroll>
  );
}

/** Read-only Git status and unified diff for the selected agent's workspace. */
export function GitTab(props: { store: FoveaStore }) {
  const store = props.store;
  const status = () => store.gitStatus();
  const diff = () => store.gitDiff();
  const branch = () => status()?.branch ?? "HEAD";
  return (
    <Scroll class="flex-1" contentClass="px-(--space-panel) py-(--space-panel)" scrollbar>
      <View class="flex-col gap-[10px]">
        <View class="flex-row items-center gap-[6px]">
          <Text class="flex-1 text-(--size-label) font-semibold text-ink">Git</Text>
          <Press
            testID="git-refresh"
            label="刷新 Git 状态"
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
        <If
          when={status()}
          else={
            <Text class="text-(--size-caption) text-subtle">
              {store.agent() ? "正在读取 Git 状态…" : "选择 Agent 后查看其工作区 Git 状态。"}
            </Text>
          }
        >
          <If when={status()?.isGit} else={<Text class="text-(--size-caption) text-subtle">当前工作区不是 Git 仓库。</Text>}>
            <View class="flex-row items-center gap-[7px]">
              <Badge text={branch()} tone="ok" />
              <Text class="text-(--size-caption) font-mono text-subtle">Git</Text>
              <If when={(status()?.ahead ?? 0) > 0 || (status()?.behind ?? 0) > 0}>
                <Text class="text-(--size-caption) font-mono text-subtle">
                  ↑{status()?.ahead ?? 0} ↓{status()?.behind ?? 0}
                </Text>
              </If>
            </View>

            <If
              when={(status()?.files.length ?? 0) > 0}
              else={<Text class="text-(--size-caption) text-subtle">工作区干净。</Text>}
            >
              <View class="flex-col gap-[1px] rounded-(--radius-control) border border-rule-soft bg-card p-[4px]">
                <Each of={status()?.files ?? []} key={(change) => change.path}>
                  {(change) => (
                    <Press
                      testID={`git-change-${change().path}`}
                      label={`查看差异 ${change().path}`}
                      onPress={() => void store.loadGitDiff(change().path)}
                      class="min-h-[32px] px-[7px] justify-start gap-[8px]"
                      style={transitionStyle("background-color", "fast")}
                    >
                      <Text class="w-[18px] shrink-0 text-(--size-caption) font-mono text-warn">{change().status}</Text>
                      <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                        {change().path}
                      </Text>
                    </Press>
                  )}
                </Each>
              </View>
            </If>

            <If when={diff()}>
              <View class="flex-col gap-[6px]">
                <View class="flex-row items-center gap-[6px]">
                  <Text
                    testID="git-diff-path"
                    class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
                    style={{ numberOfLines: 1 }}
                  >
                    {diff()?.path ?? "全部改动"}
                  </Text>
                  <Press
                    testID="git-diff-all"
                    label="查看全部差异"
                    onPress={() => void store.loadGitDiff(null)}
                    class="h-[24px] px-[6px]"
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">全部</Text>
                  </Press>
                  <If when={diff()?.truncated}>
                    <Badge text="内容已截断" tone="warn" />
                  </If>
                </View>
                <If
                  when={(diff()?.patch.trim().length ?? 0) > 0}
                  else={<Text class="text-(--size-caption) text-subtle">没有可显示的文本差异。</Text>}
                >
                  <View testID="git-diff-view" class="rounded-(--radius-control) border border-rule-soft bg-card overflow-hidden">
                    <DiffView patch={diff()?.patch ?? ""} fontSize={12} lineHeight={1.6} />
                  </View>
                </If>
              </View>
            </If>
          </If>
        </If>
      </View>
    </Scroll>
  );
}
