import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { ResizablePanel, ResizablePanelGroup, Select, Tabs, TabsList, TabsTrigger } from "nsh-ui";
import { currentWindow } from "nsh/desktop";
import { Glyph, IconButton, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { FilesTab } from "./workspace/FilesTab";
import { GitTab } from "./workspace/GitTab";
import { TerminalTab } from "./TerminalPanel";
import { PreviewTab } from "./workspace/PreviewTab";
import type { FoveaStore } from "../store";

export interface RightPanelProps {
  store: FoveaStore;
  onClose: () => void;
  /** False while the desktop panel is visually closed; pauses polling and tab side effects. */
  open?: boolean;
}

export function RightPanel(props: RightPanelProps) {
  const store = props.store;
  const tab = () => store.rightTab();
  const setTab = (next: "files" | "git" | "terminal" | "preview") => store.rightTab.set(next);
  const visible = () => props.open !== false;
  const split = signal(false);
  const secondary = signal<"files" | "git" | "terminal" | "preview" | null>(null);
  const splitTab = () =>
    secondary() && secondary() !== tab()
      ? secondary()!
      : tab() === "terminal"
        ? "preview"
        : "terminal";
  const tabLabel = (value: string) =>
    value === "files"
      ? t("workspace.tabFiles")
      : value === "git"
        ? t("workspace.tabGit")
        : value === "terminal"
          ? t("workspace.tabTerminal")
          : t("workspace.tabPreview");
  const content = (name: string) => {
    if (name === "files") return <FilesTab store={store} active={visible} />;
    if (name === "git") return <GitTab store={store} />;
    if (name === "terminal") return <TerminalTab store={store} />;
    return <PreviewTab />;
  };
  effect(() => {
    if (!visible() || store.connection() !== "online") return;
    const scope = store.terminalScopeKey();
    const pane = tab();
    if (!scope || pane === "terminal" || pane === "preview") return;
    // Do not subscribe this effect to mutable editor state read by the refresh itself.
    let disposed = false;
    void Promise.resolve().then(() => {
      if (disposed) return;
      void store.workbench.refreshWorkspace();
      void store.workbench.pollWorkspaceChanges();
    });
    const timer = setInterval(() => void store.workbench.pollWorkspaceChanges(), 4000);
    const stopFocus = currentWindow()?.on("focusChange", ({ focused }) => {
      if (!focused) return;
      void store.workbench.pollWorkspaceChanges();
      void store.refreshAttention();
    });
    return () => {
      disposed = true;
      clearInterval(timer);
      stopFocus?.();
    };
  });

  return (
    <View
      class="flex-1 min-h-0 flex-col bg-canvas"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <View class="h-[46px] flex-row items-center gap-[8px] px-(--space-panel)">
        <Text class="text-(--size-body) font-semibold text-ink">{t("workspace.title")}</Text>
        <View class="flex-1 min-w-0 flex-row items-center gap-[5px] justify-end">
          <If when={store.workbench.gitStatus()?.isGit}>
            <Glyph mark="⑂" />
            <Text testID="right-branch" class="shrink min-w-0 text-(--size-caption) font-mono text-muted-foreground"
              style={{ numberOfLines: 1 }}>
              {store.workbench.gitStatus()?.branch ?? "HEAD"}
            </Text>
          </If>
        </View>
        <If when={split()}>
          <Select
            triggerTestID="right-split-tab"
            accessibilityLabel={t("workspace.split")}
            items={(["files", "git", "terminal", "preview"] as const).map((value) => ({
              value,
              title: tabLabel(value),
            }))}
            value={splitTab()}
            size="sm"
            class="w-[92px]"
            onChange={({ value }) => {
              if (value) secondary.set(value as "files" | "git" | "terminal" | "preview");
            }}
          />
        </If>
        <Press
          testID="right-split-toggle"
          label={t("workspace.split")}
          selected={split()}
          onPress={() => split.set(!split())}
          class="h-[26px] px-[6px]"
        >
          <Glyph mark="◫" />
        </Press>
        <IconButton small onPress={props.onClose} label={t("common.close")} mark="×" />
      </View>
      <View class="px-(--space-panel) pb-[8px] border-b border-rule-soft">
        <Tabs value={tab()} onChange={({ value }) => setTab(value as "files" | "git" | "terminal" | "preview")}>
          <TabsList size="sm" accessibilityLabel={t("a11y.rightTabs")} class="w-full">
            <TabsTrigger value="files" testID="right-tab-files" class="flex-1">
              <View class="flex-row items-center justify-center gap-[5px]">
                <Glyph mark="folder" />
                <Text class="text-(--size-label)">{t("workspace.tabFiles")}</Text>
              </View>
            </TabsTrigger>
            <TabsTrigger value="git" testID="right-tab-git" class="flex-1">
              <View class="flex-row items-center justify-center gap-[5px]">
                <Glyph mark="⑃" />
                <Text class="text-(--size-label)">{t("workspace.tabGit")}</Text>
              </View>
            </TabsTrigger>
            <TabsTrigger value="terminal" testID="right-tab-terminal" class="flex-1">
              <View class="flex-row items-center justify-center gap-[5px]">
                <Glyph mark=">_" />
                <Text class="text-(--size-label)">{t("workspace.tabTerminal")}</Text>
              </View>
            </TabsTrigger>
            <TabsTrigger value="preview" testID="right-tab-preview" class="flex-1">
              <View class="flex-row items-center justify-center gap-[5px]">
                <Glyph mark="▣" />
                <Text class="text-(--size-label)">{t("workspace.tabPreview")}</Text>
              </View>
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </View>

      <If
        when={split()}
        else={<View class="flex-1 min-h-0">{content(tab())}</View>}
      >
        <View testID="right-split" class="flex-1 min-h-0">
          <ResizablePanelGroup axis="vertical" class="flex-1 min-h-0" handleAccessibilityLabel={t("workspace.split")}>
            <ResizablePanel minSize={80}>
              <View class="flex-1 min-h-0">{content(tab())}</View>
            </ResizablePanel>
            <ResizablePanel minSize={80}>
              <View class="flex-1 min-h-0">{content(splitTab())}</View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
      </If>
    </View>
  );
}
