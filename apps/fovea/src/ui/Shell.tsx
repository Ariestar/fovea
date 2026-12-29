import { keymap, signal, Text, View, windowSize } from "nsh";
import { Sheet } from "nsh/base";
import type { JSX } from "nsh";
import { DirectiveDialog, InstructionDetailDialog } from "./Attention";
import { CommandPalette } from "./CommandPalette";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { BranchDialog, ConnectDialog, HomeDialog, StashDialog, ThinkDialog } from "./dialogs";
import type { BranchSeed } from "./dialogs";
import { Conversation } from "./Conversation";
import { MergeDialog } from "./Merge";
import type { MergeSeed } from "./Merge";
import { createPresence, transitionStyle } from "./motion";
import { RightPanel } from "./RightPanel";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";
import { Worktree } from "./Worktree";
import { WorkbenchSettings } from "./WorkbenchSettings";
import type { PaletteCommand } from "./CommandPalette";
import type { FoveaStore } from "../store";
import { rightWidth, sidebarWidth } from "../theme";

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
  const paletteOpen = signal(false);
  const shortcutsOpen = signal(false);
  const worktreeOpen = signal(false);
  const workbenchOpen = signal(false);
  const spotlight = signal(false);
  const composerFocus = signal(0);
  const instructionId = signal<string | null>(null);
  const branchSeed = signal<BranchSeed | null>(null);
  const mergeSeed = signal<MergeSeed | null>(null);
  const online = () => store.connection() === "online";
  const dialogOpen = () =>
    directiveOpen() ||
    instructionId() !== null ||
    mergeSeed() !== null ||
    branchOpen() ||
    homeOpen() ||
    connectOpen() ||
    thinkOpen() ||
    stashOpen() ||
    worktreeOpen() ||
    workbenchOpen();
  const overlayOpen = () => dialogOpen() || paletteOpen() || shortcutsOpen();
  const toggleSpotlight = () => spotlight.set(!spotlight());
  const focusComposer = () => composerFocus.set(composerFocus() + 1);
  const toggleShortcuts = () => {
    if (shortcutsOpen()) {
      shortcutsOpen.set(false);
      return;
    }
    if (dialogOpen()) return;
    paletteOpen.set(false);
    shortcutsOpen.set(true);
  };
  const togglePalette = () => {
    if (paletteOpen()) {
      paletteOpen.set(false);
      return;
    }
    if (overlayOpen()) return;
    paletteOpen.set(true);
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
    },
    { when: "notEditing" },
  );
  keymap.bind("mod+k", togglePalette);

  const desktopSidebar = createPresence(() => !compact() && !sidebarHidden() && !spotlight(), {
    enter: "fromLeft",
    exit: "fromLeft",
    enterSpeed: "fast",
    exitSpeed: "instant",
  });
  const desktopRight = createPresence(() => !compact() && rightOpen() && !spotlight(), {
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
          store.showNotice("已开出空白子分支草稿");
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
      id: "toggle-sidebar",
      label: "Toggle sidebar",
      hint: "view",
      icon: "◧",
      keywords: ["sidebar", "nav", "侧栏", "侧边栏"],
      run: toggleSidebar,
    },
    {
      id: "toggle-evidence",
      label: "Toggle evidence",
      hint: "view",
      icon: "◫",
      keywords: ["evidence", "right", "panel", "证据", "上下文"],
      run: toggleRight,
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
      run: () => workbenchOpen.set(true),
    },
    {
      id: "shortcuts",
      label: "Keyboard shortcuts",
      hint: "?",
      icon: "⌨",
      keywords: ["keyboard", "shortcuts", "help", "快捷键", "帮助"],
      run: () => shortcutsOpen.set(true),
    },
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
      onOpenPalette={() => { onNavigate?.(); paletteOpen.set(true); }}
      onOpenShortcuts={() => { onNavigate?.(); shortcutsOpen.set(true); }}
      onOpenInstruction={(id) => { onNavigate?.(); instructionId.set(id); }}
      onOpenWorkbench={() => { onNavigate?.(); workbenchOpen.set(true); }}
      onNavigate={onNavigate}
    />
  );

  return (
    <View
      class="flex-1 flex-row bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
      style={transitionStyle("background-color", "normal")}
    >
      <If when={desktopSidebar.mounted()}>
        <View
          testID="sidebar-panel"
          class="bg-sidebar border-r border-rule overflow-hidden"
          style={{
            width: sidebarWidth,
            ...desktopSidebar.motion.style,
            ...transitionStyle("background-color, border-color", "normal"),
          }}
        >
          {sidebar()}
        </View>
      </If>

      <View
        class="flex-1 min-w-0 flex-col bg-background"
        style={transitionStyle("background-color", "normal")}
      >
        <Topbar
          store={store}
          compact={compact()}
          sidebarVisible={!sidebarHidden() && !spotlight()}
          rightOpen={rightOpen()}
          spotlight={spotlight()}
          onToggleSpotlight={toggleSpotlight}
          onOpenPalette={() => paletteOpen.set(true)}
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

        <View class="flex-1 min-h-0 flex-row"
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
            if (dx > 64 && dx > 2 * Math.abs(event.pagePosition.y - start.y)) store.beginBranch();
          }}
        >
          <Conversation
            store={store}
            compact={compact()}
            onOpenBranch={(seed) => openBranch(seed)}
            onShowEvidence={() => rightOpen.set(true)}
            onOpenPark={() => stashOpen.set(true)}
            onMergeParent={openMerge}
            focusRequest={composerFocus}
          />
          <If when={desktopRight.mounted()}>
            <View
              testID="right-panel"
              class="overflow-hidden"
              style={{
                width: rightWidth,
                ...desktopRight.motion.style,
                ...transitionStyle("border-color", "normal"),
              }}
            >
              <RightPanel store={store} onClose={() => rightOpen.set(false)} />
            </View>
          </If>
        </View>
      </View>

      <Sheet
        open={compact() && mobileNav()}
        onOpenChange={(event) => mobileNav.set(event.open)}
        side="left"
        closeOnSwipe
        popupClass="bg-sidebar"
        popupStyle={{ width: 282 }}
        backdropClass="bg-scrim/30"
        accessibilityLabel="分支与 Parked"
      >
        {sidebar(() => mobileNav.set(false))}
      </Sheet>

      <Sheet
        open={compact() && rightOpen()}
        onOpenChange={(event) => {
          if (!event.open) rightOpen.set(false);
        }}
        side="right"
        popupClass="bg-canvas"
        popupStyle={{ width: "94%" }}
        backdropClass="bg-scrim/30"
        accessibilityLabel="上下文与证据"
      >
        <RightPanel store={store} onClose={() => rightOpen.set(false)} />
      </Sheet>

      <ConnectDialog
        store={store}
        open={connectOpen()}
        onOpenChange={(open) => connectOpen.set(open)}
      />
      <HomeDialog store={store} open={homeOpen()} onOpenChange={(open) => homeOpen.set(open)} />
      <If when={branchOpen()}>
        <BranchDialog
          store={store}
          open={branchOpen()}
          seed={branchSeed()}
          onOpenChange={(open) => {
            branchOpen.set(open);
            if (!open) branchSeed.set(null);
          }}
        />
      </If>
      <ThinkDialog store={store} open={thinkOpen()} onOpenChange={(open) => thinkOpen.set(open)} />
      <StashDialog store={store} open={stashOpen()} onOpenChange={(open) => stashOpen.set(open)} />
      <If when={directiveOpen()}>
        <DirectiveDialog store={store} onClose={() => directiveOpen.set(false)} />
      </If>
      <If when={instructionId()}>
        <InstructionDetailDialog
          store={store}
          instructionId={instructionId() ?? ""}
          onClose={() => instructionId.set(null)}
        />
      </If>
      <If when={worktreeOpen()}>
        <Worktree
          store={store}
          onClose={() => worktreeOpen.set(false)}
          onSelect={(id) => void store.selectConversation(id)}
        />
      </If>
      <WorkbenchSettings
        store={store}
        open={workbenchOpen()}
        onOpenChange={(open) => workbenchOpen.set(open)}
      />
      <If when={mergeSeed()}>
        <MergeDialog
          store={store}
          seed={mergeSeed() as MergeSeed}
          onClose={() => mergeSeed.set(null)}
        />
      </If>
      <If when={paletteOpen()}>
        <CommandPalette commands={commands} onClose={() => paletteOpen.set(false)} />
      </If>
      <If when={shortcutsOpen()}>
        <KeyboardShortcuts onClose={() => shortcutsOpen.set(false)} />
      </If>
    </View>
  );
}
