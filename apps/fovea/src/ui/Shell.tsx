import { Clipboard, effect, keymap, signal, Text, untracked, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh-ui";
import type { JSX, ViewRef } from "nsh";
import { DirectiveDialog, InstructionDetailDialog } from "./Attention";
import { IconButton } from "./atoms";
import { CommandPalette } from "./CommandPalette";
import { openMessageMenu } from "./ContextMenu";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { BranchDialog, ConnectDialog, HomeDialog, ResetSessionDialog, ReturnNoteDialog, StashDialog, ThinkDialog } from "./dialogs";
import type { BranchSeed } from "./dialogs";
import { Conversation } from "./Conversation";
import { MergeDialog } from "./Merge";
import type { MergeSeed } from "./Merge";
import { createPresence, dimStyle, layoutReflow, pageMorphKey, transitionStyle } from "./motion";
import { RightPanel } from "./RightPanel";
import { PullRequestPage } from "./workspace/PullRequestPage";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";
import { Worktree } from "./Worktree";
import { SettingsPage } from "./SettingsPage";
import type { SettingsSection } from "./SettingsPage";
import type { PaletteCommand } from "./CommandPalette";
import type { FoveaStore } from "../store";
import { t } from "nsh/i18n";

export function Shell(props: { store: FoveaStore }) {
  const store = props.store;
  const compact = () => windowSize().width < 900;
  const sidebarHidden = signal(false);
  const mobileNav = signal(false);
  const rightOpen = signal(false);
  const wideInspector = signal(false);
  // Reserve a readable center column and both resize handles during review.
  const reviewWidth = () => windowSize().width - (sidebarHidden() ? 1 : store.sidebarWidth() + 2) - 400;
  const inspectorWidth = () => wideInspector() ? Math.max(store.rightWidth(), reviewWidth()) : store.rightWidth();
  const toggleInspectorWidth = () => {
    reflowCenter();
    wideInspector.set(!wideInspector());
  };
  const closeInspector = () => {
    wideInspector.set(false);
    rightOpen.set(false);
  };
  const connectOpen = signal(false);
  const homeOpen = signal(false);
  const thinkOpen = signal(false);
  const stashOpen = signal(false);
  const branchOpen = signal(false);
  const directiveOpen = signal(false);
  const palette = signal<"commands" | "files" | null>(null);
  const shortcutsOpen = signal(false);
  const worktreeOpen = signal(false);
  const settingsOpen = signal(false);
  const settingsSection = signal<SettingsSection>("appearance");
  const spotlight = store.spotlight;
  const composerFocus = signal(0);
  const instructionId = signal<string | null>(null);
  const returnNoteOpen = signal(false);
  const resetSessionOpen = signal(false);
  const branchSeed = signal<BranchSeed | null>(null);
  const mergeSeed = signal<MergeSeed | null>(null);
  const online = () => store.connection() === "online";
  const prDetailOpen = store.prDetailOpen;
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
    resetSessionOpen() ||
    prDetailOpen();
  const overlayOpen = () =>
    dialogOpen() ||
    palette() !== null ||
    shortcutsOpen() ||
    settingsOpen() ||
    instructionId() !== null;
  const modalPage = (): string | null => {
    if (palette() !== null) return "palette";
    if (shortcutsOpen()) return "shortcuts";
    if (mergeSeed() !== null) return "merge";
    if (worktreeOpen()) return "worktree";
    if (directiveOpen()) return "directive";
    if (resetSessionOpen()) return "reset";
    if (prDetailOpen()) return "pr";
    if (returnNoteOpen()) return "return";
    if (stashOpen()) return "stash";
    if (thinkOpen()) return "think";
    if (branchOpen()) return "branch";
    if (homeOpen()) return "home";
    if (connectOpen()) return "connect";
    return null;
  };
  effect(() => {
    if (modalPage() === null) pageMorphKey.set(null);
  });
  const openSettings = (section: SettingsSection) => {
    instructionId.set(null);
    palette.set(null);
    settingsSection.set(section);
    settingsOpen.set(true);
  };
  const toggleSpotlight = () => spotlight.set(!spotlight());
  const focusComposer = () => composerFocus.set(composerFocus() + 1);
  type Area = "sidebar" | "conversation" | "composer" | "workspace";
  let area: Area | null = null;
  let navigation: ViewRef | null = null;
  let inspector: ViewRef | null = null;
  const cycleFocus = (direction: 1 | -1) => {
    if (overlayOpen() || mobileNav() || (compact() && rightOpen())) return;
    const visible: Area[] = ["conversation", "composer"];
    if (!compact() && !sidebarHidden()) visible.unshift("sidebar");
    if (!compact() && rightOpen()) visible.push("workspace");
    const index = area ? visible.indexOf(area) : -1;
    const next = visible[index < 0 ? (direction === 1 ? 0 : visible.length - 1) : (index + direction + visible.length) % visible.length];
    switch (next) {
      case "sidebar": navigation?.focus(); break;
      case "conversation": center?.focus(); break;
      case "composer": focusComposer(); break;
      case "workspace": inspector?.focus(); break;
    }
    area = next;
  };
  keymap.bind("f6", () => cycleFocus(1));
  keymap.bind("shift+f6", () => cycleFocus(-1));
  const toggleShortcuts = () => {
    if (shortcutsOpen()) {
      shortcutsOpen.set(false);
      return;
    }
    if (dialogOpen()) return;
    palette.set(null);
    shortcutsOpen.set(true);
  };
  const togglePalette = () => {
    if (palette() !== null) {
      palette.set(null);
      return;
    }
    if (overlayOpen()) return;
    palette.set("commands");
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
  keymap.bind("mod+p", () => {
    if (palette() === "files") palette.set(null);
    else if (!overlayOpen() && !mobileNav() && online() && store.terminalScopeKey()) palette.set("files");
  });
  keymap.bind("ctrl+`", () => {
    if (overlayOpen() || mobileNav() || !store.conversation()) return;
    if (rightOpen() && store.rightTab() === "terminal") closeInspector();
    else {
      store.rightTab.set("terminal");
      rightOpen.set(true);
    }
  });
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
  const reflowCenter = () => center?.animateLayout(layoutReflow("fast"));
  const desktop = () => !compact();
  const desktopSidebar = createPresence(() => !sidebarHidden(), {
    enabled: desktop,
    onReflow: reflowCenter,
    enter: "fromLeft",
    exit: "fromLeft",
    enterSpeed: "fast",
    exitSpeed: "instant",
  });
  const desktopRight = createPresence(() => rightOpen(), {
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
    else sidebarHidden.set(!sidebarHidden());
  };

  const toggleRight = () => {
    if (rightOpen()) closeInspector();
    else rightOpen.set(true);
  };

  const fileCommands = (): PaletteCommand[] => {
    if (!online()) return [];
    const files = store.workbench.workspaceIndex()?.files ?? [];
    return files.filter((file) => file.kind === "file").map(({ path }) => {
      const slash = path.lastIndexOf("/");
      return {
        id: `file-${path}`,
        label: path.slice(slash + 1),
        hint: slash < 0 ? undefined : path.slice(0, slash),
        icon: "file",
        keywords: [t("command.openFile"), "file", "open", "quick", "文件", "打开", "快速", path],
        run: () => {
          store.rightTab.set("files");
          rightOpen.set(true);
          void store.workbench.revealWorkspaceFile(path);
        },
      };
    });
  };
  const commands = (): PaletteCommand[] => [
    {
      id: "new-branch",
      label: t("command.blank"),
      hint: online() ? undefined : t("composer.offline"),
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
      label: t("dialog.stash.title"),
      hint: "P",
      icon: "bookmark",
      keywords: ["park", "stash", "暂存", "想法"],
      run: () => stashOpen.set(true),
    },
    {
      id: "contemplate",
      label: t("dialog.think.title"),
      hint: "T",
      icon: "✳",
      keywords: ["think", "contemplate", "沉思"],
      run: () => thinkOpen.set(true),
    },
    {
      id: "directive",
      label: t("dialog.directive.title"),
      icon: "◇",
      keywords: ["directive", "instruction", "指令"],
      run: () => directiveOpen.set(true),
    },
    {
      id: "copy-transcript",
      label: t("command.copy"),
      hint: "Markdown",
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
      label: t("command.reset"),
      icon: "↻",
      keywords: ["reset", "session", "fresh", "restart", "agent", "新会话", "重置", "重启"],
      disabled: !online() || !store.conversation(),
      run: () => resetSessionOpen.set(true),
    },
    {
      id: "return-note",
      label: t("command.note"),
      icon: "◷",
      keywords: ["return", "note", "handoff", "reentry", "回来", "交接", "备注", "离开"],
      disabled: !online() || !store.conversation(),
      run: () => returnNoteOpen.set(true),
    },
    {
      id: "toggle-sidebar",
      label: t("command.sidebar"),
      icon: "◧",
      keywords: ["toggle", "sidebar", "nav", "侧栏", "侧边栏"],
      run: toggleSidebar,
    },
    {
      id: "toggle-workspace",
      label: t("command.workspace"),
      icon: "◫",
      keywords: ["toggle", "workspace", "files", "git", "terminal", "right", "panel", "工作区"],
      run: toggleRight,
    },
    {
      id: "agent-tui",
      label: t("command.terminal"),
      icon: ">_",
      keywords: ["agent", "tui", "terminal", "cli", "原生"],
      disabled: !online() || !store.agent()?.interactive,
      run: () => {
        store.rightTab.set("terminal");
        rightOpen.set(true);
        void store.startAgentTui();
      },
    },
    {
      id: "focus-composer",
      label: t("command.composer"),
      icon: "✧",
      keywords: ["composer", "input", "focus", "输入", "聚焦"],
      run: focusComposer,
    },
    {
      id: "worktree",
      label: t("command.worktree"),
      icon: "⑃",
      keywords: ["worktree", "branches", "overview", "graph", "分支", "总览"],
      disabled: !online(),
      run: () => worktreeOpen.set(true),
    },
    {
      id: "spotlight",
      label: t("command.focus"),
      hint: "F",
      icon: "focus",
      keywords: ["toggle", "spotlight", "focus", "专注", "聚焦"],
      run: toggleSpotlight,
    },
    {
      id: "workbench-settings",
      label: t("sidebar.openAgents"),
      icon: "⚙",
      keywords: ["project", "workspace", "agent", "model", "项目", "工作区", "配置"],
      disabled: !online(),
      run: () => openSettings("workspace"),
    },
    {
      id: "settings",
      label: t("command.settings"),
      icon: "⚙",
      keywords: ["settings", "appearance", "preferences", "notifications", "设置", "外观"],
      run: () => openSettings("appearance"),
    },
    {
      id: "shortcuts",
      label: t("sidebar.shortcuts"),
      hint: "?",
      icon: "⌨",
      keywords: ["keyboard", "shortcuts", "help", "快捷键", "帮助"],
      run: () => shortcutsOpen.set(true),
    },
    ...(online()
      ? store.conversations().map((branch) => ({
          id: `branch-${branch.id}`,
          label: `${t("command.branch")} · ${branch.title || t("branch.untitledIdea")}`,
          icon: "⑂",
          keywords: ["branch", "switch", "jump", "分支", "切换", "跳转", branch.id],
          run: () => {
            settingsOpen.set(false);
            void store.selectConversation(branch.id);
          },
        }))
      : []),
    ...fileCommands(),
  ];

  effect(() => {
    if (palette() !== null && online() && store.terminalScopeKey()) {
      untracked(() => {
        if (!store.workbench.workspaceIndex()) void store.workbench.loadWorkspaceIndex();
      });
    }
  });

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
      onOpenPalette={() => { onNavigate?.(); palette.set("commands"); }}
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
          sidebarVisible={!sidebarHidden()}
          settingsOpen={settingsOpen()}
          onCloseSettings={() => settingsOpen.set(false)}
          rightOpen={rightOpen()}
          spotlight={spotlight()}
          sidebarWidth={store.sidebarWidth()}
          onToggleSpotlight={toggleSpotlight}
          onOpenPalette={() => palette.set("commands")}
          onOpenWorktree={() => worktreeOpen.set(true)}
          onToggleSidebar={toggleSidebar}
          onToggleRight={toggleRight}
          onOpenHome={() => homeOpen.set(true)}
          onOpenConnect={() => connectOpen.set(true)}
          onOpenThink={() => thinkOpen.set(true)}
          onOpenStash={() => stashOpen.set(true)}
          onOpenBranch={() => openBranch(null)}
          onOpenDirective={() => directiveOpen.set(true)}
        />

        <View class="flex-1 min-h-0 flex-row">
          <If
            when={settingsOpen()}
            else={
              <View class="flex-1 min-h-0 flex-row">
                <ResizablePanelGroup
                  class="flex-1 min-h-0"
                  axis="horizontal"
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
                    if (desktopRight.mounted() && !wideInspector()) {
                      const size = sizes[index];
                      if (size && Math.abs(size - store.rightWidth()) >= 1) {
                        store.setRightWidth(size);
                      }
                    }
                  }}
                >
                  <If when={desktopSidebar.mounted()}>
                    <ResizablePanel
                      preferredSize={store.sidebarWidth()}
                      minSize={200}
                      maxSize={340}
                      fixed
                    >
                      <View
                        testID="sidebar-panel"
                        ref={(node) => { navigation = node; }}
                        focusable accessibilityLabel={t("focus.navigation")} onFocusIn={() => { area = "sidebar"; }}
                        class="w-full h-full bg-sidebar overflow-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        style={{
                          ...desktopSidebar.motion.style,
                          ...transitionStyle("background-color, border-color", "normal"),
                        }}
                      >
                        {sidebar()}
                      </View>
                    </ResizablePanel>
                  </If>

                  <ResizablePanel minSize={220}>
                    <View
                      ref={(node) => { center = node; }}
                      testID="conversation-panel" focusable accessibilityLabel={t("focus.conversation")}
                      onFocus={() => { area = "conversation"; }}
                      class="flex-1 min-w-0 min-h-0 flex-col bg-background focus-visible:ring-2 focus-visible:ring-ring"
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
                              sidebarVisible={desktopSidebar.mounted()}
                              onOpenBranch={(seed) => openBranch(seed)}
                              onOpenPark={() => stashOpen.set(true)}
                              onMergeParent={openMerge}
                              focusRequest={composerFocus}
                              onAreaFocus={(next) => { area = next; }}
                              onOpenInstruction={(id) => instructionId.set(id)}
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

                  <If when={desktopRight.mounted()}>
                    <ResizablePanel
                      preferredSize={inspectorWidth()}
                      minSize={300}
                      maxSize={wideInspector() ? null : 560}
                      fixed
                    >
                      <View
                        testID="right-panel"
                        ref={(node) => { inspector = node; }}
                        focusable accessibilityLabel={t("workspace.title")} onFocusIn={() => { area = "workspace"; }}
                        class="w-full h-full overflow-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        style={{
                          ...desktopRight.motion.style,
                          ...transitionStyle("border-color", "normal"),
                        }}
                      >
                        <View
                          testID="right-panel-dim"
                          class="w-full h-full"
                          style={dimStyle(spotlight(), "quiet")}
                        >
                          <RightPanel
                            store={store}
                            open={rightOpen()}
                            onOpenInstruction={(id) => { instructionId.set(id); }}
                            wide={wideInspector()}
                            onToggleWide={reviewWidth() > store.rightWidth() + 48 || wideInspector() ? toggleInspectorWidth : undefined}
                            onClose={closeInspector}
                          />
                        </View>
                      </View>
                    </ResizablePanel>
                  </If>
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
              <IconButton testID="compact-nav-close" onPress={() => mobileNav.set(false)} label={t("common.back")} mark="←" />
              <Text class="text-(--size-title) font-semibold text-ink">{store.home()?.name ?? "Fovea"}</Text>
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
            <RightPanel store={store} open onClose={closeInspector} onOpenInstruction={(id) => instructionId.set(id)} />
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
      <PullRequestPage store={store} open={prDetailOpen()} onClose={() => prDetailOpen.set(false)} />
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
      <If when={palette() !== null}>
        <CommandPalette
          filesOnly={palette() === "files"}
          commands={() => palette() === "files" ? fileCommands() : commands()}
          fileIndex={store.workbench.workspaceIndex()}
          error={store.workbench.workspaceError()}
          onMore={() => void store.workbench.loadWorkspaceIndex(true)}
          onClose={() => palette.set(null)}
        />
      </If>
    </View>
  );
}
