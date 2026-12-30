import { Clipboard, keymap, signal, Text, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import type { JSX, ViewRef } from "nsh";
import { DirectiveDialog, InstructionDetailDialog } from "./Attention";
import { Glyph, Press } from "./atoms";
import { CommandPalette } from "./CommandPalette";
import { openMessageMenu } from "./ContextMenu";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { BranchDialog, ConnectDialog, HomeDialog, RenameDialog, ResetSessionDialog, ReturnNoteDialog, StashDialog, ThinkDialog } from "./dialogs";
import type { BranchSeed } from "./dialogs";
import { Conversation } from "./Conversation";
import { MergeDialog } from "./Merge";
import type { MergeSeed } from "./Merge";
import { createPresence, motionTokens, transitionStyle } from "./motion";
import { RightPanel } from "./RightPanel";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";
import { Worktree } from "./Worktree";
import { SettingsPage } from "./SettingsPage";
import type { SettingsSection } from "./SettingsPage";
import type { PaletteCommand } from "./CommandPalette";
import type { FoveaStore } from "../store";
import { rightWidth, sidebarWidth } from "../theme";
import { t } from "nsh/i18n";

export function Shell(props: { store: FoveaStore }) {
  const store = props.store;
  const compact = () => windowSize().width < 900;
  const sidebarHidden = signal(false);
  const mobileNav = signal(false);
  const rightOpen = signal(false);
  const connectOpen = signal(false);
  const homeOpen = signal(false);
  const thinkOpen = signal(false);
  const stashOpen = signal(false);
  const branchOpen = signal(false);
  const directiveOpen = signal(false);
  const paletteOrigin = signal<number | "unanchored" | null>(null);
  const shortcutsOpen = signal(false);
  const worktreeOpen = signal(false);
  const settingsOpen = signal(false);
  const settingsSection = signal<SettingsSection>("appearance");
  const spotlight = signal(false);
  const composerFocus = signal(0);
  const instructionId = signal<string | null>(null);
  const renameId = signal<string | null>(null);
  const returnNoteOpen = signal(false);
  const resetSessionOpen = signal(false);
  const branchSeed = signal<BranchSeed | null>(null);
  const mergeSeed = signal<MergeSeed | null>(null);
  const online = () => store.connection() === "online";
  const dialogOpen = () =>
    directiveOpen() ||
    mergeSeed() !== null ||
    branchOpen() ||
    homeOpen() ||
    connectOpen() ||
    thinkOpen() ||
    stashOpen() ||
    worktreeOpen() ||
    returnNoteOpen() ||
    resetSessionOpen();
  const overlayOpen = () =>
    dialogOpen() ||
    paletteOrigin() !== null ||
    shortcutsOpen() ||
    settingsOpen() ||
    instructionId() !== null ||
    renameId() !== null;
  const modalPage = (): string | null => {
    if (paletteOrigin() !== null) return "palette";
    if (shortcutsOpen()) return "shortcuts";
    if (mergeSeed() !== null) return "merge";
    if (worktreeOpen()) return "worktree";
    if (directiveOpen()) return "directive";
    if (resetSessionOpen()) return "reset";
    if (returnNoteOpen()) return "return";
    if (renameId() !== null) return "rename";
    if (stashOpen()) return "stash";
    if (thinkOpen()) return "think";
    if (branchOpen()) return "branch";
    if (homeOpen()) return "home";
    if (connectOpen()) return "connect";
    return null;
  };
  const openSettings = (section: SettingsSection) => {
    instructionId.set(null);
    paletteOrigin.set(null);
    settingsSection.set(section);
    settingsOpen.set(true);
  };
  const toggleSpotlight = () => spotlight.set(!spotlight());
  const focusComposer = () => composerFocus.set(composerFocus() + 1);
  const toggleShortcuts = () => {
    if (shortcutsOpen()) {
      shortcutsOpen.set(false);
      return;
    }
    if (dialogOpen()) return;
    paletteOrigin.set(null);
    shortcutsOpen.set(true);
  };
  const togglePalette = () => {
    if (paletteOrigin() !== null) {
      paletteOrigin.set(null);
      return;
    }
    if (overlayOpen()) return;
    paletteOrigin.set("unanchored");
  };

  const openMerge = () => {
    const source = store.conversation();
    const parent = store.parentOf();
    if (!source || !parent) return;
    const latest = store.latestAssistant(source.id);
    mergeSeed.set({
      sourceId: source.id,
      targetId: parent.id,
      summary: latest?.text ?? "",
      messageId: latest?.id ?? null,
    });
  };

  // Global shortcuts never fire while an input is being edited, except Mod+K,
  // which opens the command palette without stealing text from the input.
  keymap.bind(
    {
      p: () => {
        if (!overlayOpen()) stashOpen.set(true);
      },
      t: () => {
        if (!overlayOpen()) thinkOpen.set(true);
      },
      f: () => {
        if (!overlayOpen()) toggleSpotlight();
      },
      "shift+/": toggleShortcuts,
      "mod+/": toggleShortcuts,
      "ctrl+/": toggleShortcuts,
      "shift+f10": () => {
        if (overlayOpen() || store.conversationId() === null) return;
        const messages = store.currentMessages();
        const focused = store.lastFocusedMessageId();
        const last =
          messages.find((message) => message.id === focused) ?? messages[messages.length - 1];
        if (!last) return;
        openMessageMenu({
          canBranch: online(),
          onCopy: () => {
            void Clipboard.writeText(last.text).then(
              () => store.showNotice(t("notice.copiedMessage")),
              () => store.showNotice(t("notice.copyFailed")),
            );
          },
          onForkMessage: () => {
            store.beginBranch(last.id);
            if (store.draftParentId() && store.conversationId() === null) {
              store.showNotice(t("notice.forkedMessage"));
            }
          },
          onBlankBranch: () => {
            store.beginBranch();
            if (store.draftParentId() && store.conversationId() === null) {
              store.showNotice(t("notice.blankFork"));
            }
          },
          onPark: () => stashOpen.set(true),
        });
      },
    },
    { when: "notEditing" },
  );
  keymap.bind("mod+k", togglePalette);
  keymap.bind(
    "escape",
    () => {
      if (modalPage() !== null) return;
      if (settingsOpen()) {
        settingsOpen.set(false);
        return;
      }
      if (instructionId() !== null) instructionId.set(null);
    },
    { when: "notEditing" },
  );

  let center: ViewRef | null = null;
  const reflowCenter = () => center?.animateLayout({
    type: "bezier",
    bezier: motionTokens.easing.standard,
    duration: motionTokens.duration.fast,
  });
  const desktop = () => !compact();
  const desktopSidebar = createPresence(() => !sidebarHidden() && !spotlight(), {
    enabled: desktop,
    onReflow: reflowCenter,
    enter: "fromLeft",
    exit: "fromLeft",
    enterSpeed: "fast",
    exitSpeed: "instant",
  });
  const desktopRight = createPresence(() => rightOpen() && !spotlight(), {
    enabled: desktop,
    onReflow: reflowCenter,
    enter: "fromRight",
    exit: "fromRight",
    enterSpeed: "fast",
    exitSpeed: "instant",
  });

  let drag: { x: number; y: number } | null = null;
  const toggleSidebar = () => {
    if (compact()) mobileNav.set(!mobileNav());
    else if (spotlight()) spotlight.set(false);
    else sidebarHidden.set(!sidebarHidden());
  };

  const toggleRight = () => {
    if (spotlight()) {
      spotlight.set(false);
      rightOpen.set(true);
      return;
    }
    rightOpen.set(!rightOpen());
  };

  const commands = (): PaletteCommand[] => [
    {
      id: "new-branch",
      label: "New blank branch",
      hint: online() ? "branch" : "offline",
      icon: "⑂",
      keywords: ["blank", "child", "branch", "新分支", "子分支"],
      disabled: !online() || !store.conversation(),
      run: () => {
        store.beginBranch();
        if (store.draftParentId() && store.conversationId() === null) {
          store.showNotice(t("notice.blankFork"));
        }
      },
    },
    {
      id: "park",
      label: "Park a thought",
      hint: "P",
      icon: "◫",
      keywords: ["park", "stash", "暂存", "想法"],
      run: () => stashOpen.set(true),
    },
    {
      id: "contemplate",
      label: "Contemplate",
      hint: "T",
      icon: "✳",
      keywords: ["think", "contemplate", "沉思"],
      run: () => thinkOpen.set(true),
    },
    {
      id: "directive",
      label: "New directive",
      hint: "attention",
      icon: "◇",
      keywords: ["directive", "instruction", "指令"],
      run: () => directiveOpen.set(true),
    },
    {
      id: "copy-transcript",
      label: "Copy branch transcript",
      hint: "markdown",
      icon: "⧉",
      keywords: ["copy", "transcript", "markdown", "export", "复制", "导出", "记录", "交接"],
      disabled: !online() || !store.conversation(),
      run: () => {
        void Clipboard.writeText(store.transcriptMarkdown()).then(
          () => store.showNotice(t("notice.copiedTranscript")),
          () => store.showNotice(t("notice.copyFailed")),
        );
      },
    },
    {
      id: "reset-session",
      label: "Reset Agent session",
      hint: "session",
      icon: "↻",
      keywords: ["reset", "session", "fresh", "restart", "agent", "新会话", "重置", "重启"],
      disabled: !online() || !store.conversation(),
      run: () => resetSessionOpen.set(true),
    },
    {
      id: "return-note",
      label: "Leave a return note",
      hint: "handoff",
      icon: "◷",
      keywords: ["return", "note", "handoff", "reentry", "回来", "交接", "备注", "离开"],
      disabled: !online() || !store.conversation(),
      run: () => returnNoteOpen.set(true),
    },
    {
      id: "toggle-sidebar",
      label: "Toggle sidebar",
      hint: "view",
      icon: "◧",
      keywords: ["sidebar", "nav", "侧栏", "侧边栏"],
      run: toggleSidebar,
    },
    {
      id: "toggle-workspace",
      label: "Toggle workspace",
      hint: "view",
      icon: "◫",
      keywords: ["workspace", "files", "git", "terminal", "right", "panel", "工作区"],
      run: toggleRight,
    },
    {
      id: "agent-tui",
      label: "Open Agent TUI",
      hint: "terminal",
      icon: ">_",
      keywords: ["agent", "tui", "terminal", "cli", "原生"],
      disabled: !online() || !store.agent(),
      run: () => {
        store.rightTab.set("terminal");
        rightOpen.set(true);
        void store.startAgentTui();
      },
    },
    {
      id: "focus-composer",
      label: "Focus composer",
      hint: "focus",
      icon: "✧",
      keywords: ["composer", "input", "focus", "输入", "聚焦"],
      run: focusComposer,
    },
    {
      id: "worktree",
      label: "Open worktree",
      hint: "graph",
      icon: "⑃",
      keywords: ["worktree", "branches", "overview", "graph", "分支", "总览"],
      disabled: !online(),
      run: () => worktreeOpen.set(true),
    },
    {
      id: "spotlight",
      label: "Toggle spotlight",
      hint: "F",
      icon: "✧",
      keywords: ["spotlight", "focus", "专注", "聚焦"],
      run: toggleSpotlight,
    },
    {
      id: "workbench-settings",
      label: "Projects & Agents",
      hint: "workspace",
      icon: "⚙",
      keywords: ["project", "workspace", "agent", "model", "项目", "工作区", "配置"],
      disabled: !online(),
      run: () => openSettings("workspace"),
    },
    {
      id: "settings",
      label: "Open settings",
      hint: "preferences",
      icon: "⚙",
      keywords: ["settings", "appearance", "preferences", "notifications", "设置", "外观"],
      run: () => openSettings("appearance"),
    },
    {
      id: "shortcuts",
      label: "Keyboard shortcuts",
      hint: "?",
      icon: "⌨",
      keywords: ["keyboard", "shortcuts", "help", "快捷键", "帮助"],
      run: () => shortcutsOpen.set(true),
    },
    ...(online()
      ? store.conversations().map((branch) => ({
          id: `branch-${branch.id}`,
          label: `Open branch · ${branch.title || "未命名分支"}`,
          hint: "branch",
          icon: "⑂",
          keywords: ["branch", "switch", "jump", "分支", "切换", "跳转", branch.id],
          run: () => {
            settingsOpen.set(false);
            void store.selectConversation(branch.id);
          },
        }))
      : []),
  ];

  const openBranch = (seed: BranchSeed | null) => {
    branchSeed.set(seed);
    branchOpen.set(true);
  };

  const sidebar = (onNavigate?: () => void): JSX.Element => (
    <Sidebar
      store={store}
      onOpenBranch={() => { onNavigate?.(); openBranch(null); }}
      onOpenThink={() => { onNavigate?.(); thinkOpen.set(true); }}
      onOpenStash={() => { onNavigate?.(); stashOpen.set(true); }}
      onOpenDirective={() => { onNavigate?.(); directiveOpen.set(true); }}
      onOpenPalette={() => { onNavigate?.(); paletteOrigin.set("unanchored"); }}
      activeInstructionId={instructionId()}
      onOpenInstruction={(id) => { onNavigate?.(); instructionId.set(id); }}
      onFocusComposer={() => { if (instructionId() !== null) instructionId.set(null); focusComposer(); }}
      onOpenSettings={() => { onNavigate?.(); openSettings("appearance"); }}
      onOpenAgents={() => { onNavigate?.(); openSettings("workspace"); }}
      onOpenShortcuts={() => { onNavigate?.(); toggleShortcuts(); }}
      onNavigate={onNavigate}
    />
  );

  return (
    <View
      sharedScope={store.homeId() ?? undefined}
      class="flex-1 flex-col bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
      style={transitionStyle("background-color", "normal")}
    >
      <View
        class="flex-1 min-h-0 flex-col"
        accessibilityElementsHidden={modalPage() !== null}
        importantForAccessibility={modalPage() !== null ? "no-hide-descendants" : "auto"}
        style={{ pointerEvents: modalPage() !== null ? "none" : "auto" }}
      >
        <Topbar
          store={store}
          compact={compact()}
          sidebarVisible={!sidebarHidden() && !spotlight()}
          settingsOpen={settingsOpen()}
          rightOpen={rightOpen()}
          spotlight={spotlight()}
          sidebarWidth={store.sidebarWidth()}
          onToggleSpotlight={toggleSpotlight}
          onOpenPalette={() => paletteOrigin.set("unanchored")}
          onOpenWorktree={() => worktreeOpen.set(true)}
          onToggleSidebar={toggleSidebar}
          onToggleRight={toggleRight}
          onOpenHome={() => homeOpen.set(true)}
          onOpenConnect={() => connectOpen.set(true)}
          onOpenThink={() => thinkOpen.set(true)}
          onOpenStash={() => stashOpen.set(true)}
          onOpenBranch={() => openBranch(null)}
          onOpenDirective={() => directiveOpen.set(true)}
          onRenameBranch={() => {
            const id = store.conversationId();
            if (id) renameId.set(id);
          }}
        />

        <View class="flex-1 min-h-0 flex-row">
          <If
            when={settingsOpen()}
            else={
              <View class="flex-1 min-h-0 flex-row">
                <ResizablePanelGroup
                  class="flex-1 min-h-0"
                  axis="horizontal"
                  handleClass="bg-rule-soft group-hover:bg-ring/50 group-active:bg-ring"
                  handleThumbClass="h-5 w-[3px] rounded-full bg-subtle opacity-0 group-hover:opacity-30 group-active:opacity-60"
                  handleAccessibilityLabel={t("workbench.resizablePanels")}
                  onResize={({ sizes }) => {
                    let index = 0;
                    if (desktopSidebar.mounted()) {
                      const size = sizes[index];
                      index += 1;
                      if (size && Math.abs(size - store.sidebarWidth()) >= 1) {
                        store.setSidebarWidth(size);
                      }
                    }
                    index += 1;
                    if (desktopRight.mounted()) {
                      const size = sizes[index];
                      if (size && Math.abs(size - store.rightWidth()) >= 1) {
                        store.setRightWidth(size);
                      }
                    }
                  }}
                >
                  <ResizablePanel
                    visible={desktopSidebar.mounted()}
                    size={store.sidebarWidth()}
                    minSize={200}
                    maxSize={340}
                    fixed
                  >
                    <View
                      testID="sidebar-panel"
                      class="w-full h-full bg-sidebar border-r border-rule-soft overflow-hidden"
                      style={{
                        ...desktopSidebar.motion.style,
                        ...transitionStyle("background-color, border-color", "normal"),
                      }}
                    >
                      {sidebar()}
                    </View>
                  </ResizablePanel>

                  <ResizablePanel minSize={220}>
                    <View
                      ref={(node) => { center = node; }}
                      class="flex-1 min-w-0 min-h-0 flex-col bg-background"
                      style={transitionStyle("background-color", "normal")}
                    >
                      <If
                        when={instructionId() !== null}
                        else={
                          <View
                            class="flex-1 min-h-0 flex-row"
                            onMouseMove={(event) => {
                              if (event.pressedButton !== "right") drag = null;
                              else drag ??= event.pagePosition;
                            }}
                            onMouseLeave={() => { drag = null; }}
                            onMouseUp={(event) => {
                              const start = drag;
                              drag = null;
                              if (!start || event.button !== "right") return;
                              const dx = event.pagePosition.x - start.x;
                              if (dx > 64 && dx > 2 * Math.abs(event.pagePosition.y - start.y)) {
                                store.beginBranch();
                              }
                            }}
                          >
                            <Conversation
                              store={store}
                              onEditReturnNote={() => returnNoteOpen.set(true)}
                              onResetSession={() => resetSessionOpen.set(true)}
                              onOpenWorkspaceSettings={() => openSettings("workspace")}
                              compact={compact()}
                              onOpenBranch={(seed) => openBranch(seed)}
                              onOpenPark={() => stashOpen.set(true)}
                              onMergeParent={openMerge}
                              focusRequest={composerFocus}
                            />
                          </View>
                        }
                      >
                        <InstructionDetailDialog
                          store={store}
                          instructionId={instructionId() ?? ""}
                          onClose={() => instructionId.set(null)}
                        />
                      </If>
                    </View>
                  </ResizablePanel>

                  <ResizablePanel
                    visible={desktopRight.mounted()}
                    size={store.rightWidth()}
                    minSize={300}
                    maxSize={560}
                    fixed
                  >
                    <View
                      testID="right-panel"
                      class="w-full h-full overflow-hidden"
                      style={{
                        ...desktopRight.motion.style,
                        ...transitionStyle("border-color", "normal"),
                      }}
                    >
                      <RightPanel store={store} open={rightOpen() && !spotlight()} onClose={() => rightOpen.set(false)} />
                    </View>
                  </ResizablePanel>
                </ResizablePanelGroup>

              </View>
            }
          >
            <SettingsPage
              store={store}
              section={settingsSection()}
              onSection={(section) => settingsSection.set(section)}
              onOpenConnect={() => connectOpen.set(true)}
              onOpenHome={() => homeOpen.set(true)}
              onClose={() => settingsOpen.set(false)}
            />
          </If>
        </View>

        <If when={compact() && mobileNav()}>
          <View
            testID="compact-nav-page"
            class="flex-col bg-sidebar"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 90 }}
          >
            <View class="h-[48px] shrink-0 flex-row items-center gap-[10px] px-[12px] border-b border-rule-soft">
              <Press
                testID="compact-nav-close"
                onPress={() => mobileNav.set(false)}
                label="返回"
                class="w-[32px] h-[32px]"
              >
                <Glyph mark="←" />
              </Press>
            </View>
            <View class="flex-1 min-h-0">{sidebar(() => mobileNav.set(false))}</View>
          </View>
        </If>

        <If when={compact() && rightOpen()}>
          <View
            testID="compact-workspace-page"
            class="flex-col bg-background"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 90 }}
          >
            <RightPanel store={store} open onClose={() => rightOpen.set(false)} />
          </View>
        </If>
      </View>

      <ConnectDialog
        store={store}
        open={connectOpen()}
        onOpenChange={(open) => connectOpen.set(open)}
      />
      <HomeDialog store={store} open={homeOpen()} onOpenChange={(open) => homeOpen.set(open)} />
      <If when={branchOpen()}>
        <BranchDialog
          store={store}
          open
          seed={branchSeed()}
          onOpenChange={(open) => {
            branchOpen.set(open);
            if (!open) branchSeed.set(null);
          }}
        />
      </If>
      <ThinkDialog store={store} open={thinkOpen()} onOpenChange={(open) => thinkOpen.set(open)} />
      <StashDialog store={store} open={stashOpen()} onOpenChange={(open) => stashOpen.set(open)} />
      <RenameDialog store={store} target={renameId()} onClose={() => renameId.set(null)} />
      <ReturnNoteDialog
        store={store}
        open={returnNoteOpen()}
        onOpenChange={(open) => returnNoteOpen.set(open)}
      />
      <ResetSessionDialog
        store={store}
        open={resetSessionOpen()}
        onOpenChange={(open) => resetSessionOpen.set(open)}
      />
      <If when={directiveOpen()}>
        <DirectiveDialog store={store} onClose={() => directiveOpen.set(false)} />
      </If>
      <If when={worktreeOpen()}>
        <Worktree
          store={store}
          onClose={() => worktreeOpen.set(false)}
          onSelect={(id) => void store.selectConversation(id)}
        />
      </If>
      <If when={mergeSeed()}>
        <MergeDialog
          store={store}
          seed={mergeSeed() as MergeSeed}
          onClose={() => mergeSeed.set(null)}
        />
      </If>
      <If when={shortcutsOpen()}>
        <KeyboardShortcuts onClose={() => shortcutsOpen.set(false)} />
      </If>
      <If when={paletteOrigin() !== null}>
        <CommandPalette commands={commands} onClose={() => paletteOrigin.set(null)} />
      </If>
    </View>
  );
}
