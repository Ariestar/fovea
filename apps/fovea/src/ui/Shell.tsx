import { keymap, signal, Text, View, windowSize } from "nsh";
import { Sheet } from "nsh/base";
import type { JSX } from "nsh";
import { DirectiveDialog, InstructionDetailDialog } from "./Attention";
import { BranchDialog, ConnectDialog, HomeDialog, StashDialog, ThinkDialog } from "./dialogs";
import type { BranchSeed } from "./dialogs";
import { Conversation } from "./Conversation";
import { MergeDialog } from "./Merge";
import type { MergeSeed } from "./Merge";
import { createPresence, transitionStyle } from "./motion";
import { RightPanel } from "./RightPanel";
import { Sidebar } from "./Sidebar";
import { Topbar } from "./Topbar";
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
  const instructionId = signal<string | null>(null);
  const branchSeed = signal<BranchSeed | null>(null);
  const mergeSeed = signal<MergeSeed | null>(null);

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

  // Global shortcuts never fire while an input is being edited.
  keymap.bind(
    {
      p: () => {
        if (!directiveOpen() && !instructionId() && !mergeSeed() && !branchOpen() && !homeOpen() && !connectOpen()) {
          stashOpen.set(true);
        }
      },
      t: () => {
        if (!directiveOpen() && !instructionId() && !mergeSeed() && !branchOpen() && !homeOpen() && !connectOpen()) {
          thinkOpen.set(true);
        }
      },
      "mod+k": () => {
        if (!instructionId() && !mergeSeed() && !branchOpen() && !homeOpen() && !connectOpen()) {
          directiveOpen.set(true);
        }
      },
    },
    { when: "notEditing" },
  );

  const desktopSidebar = createPresence(() => !compact() && !sidebarHidden(), {
    enter: "fromLeft",
    exit: "fromLeft",
    enterSpeed: "fast",
    exitSpeed: "instant",
  });
  const desktopRight = createPresence(() => !compact() && rightOpen(), {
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

  const toggleRight = () => rightOpen.set(!rightOpen());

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
      onOpenInstruction={(id) => { onNavigate?.(); instructionId.set(id); }}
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
          sidebarVisible={!sidebarHidden()}
          rightOpen={rightOpen()}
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
      <If when={mergeSeed()}>
        <MergeDialog
          store={store}
          seed={mergeSeed() as MergeSeed}
          onClose={() => mergeSeed.set(null)}
        />
      </If>
    </View>
  );
}
