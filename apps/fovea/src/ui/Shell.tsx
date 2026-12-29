import { signal, Text, View, windowSize } from "nsh";
import { Sheet } from "nsh/base";
import type { JSX } from "nsh";
import { BranchDialog, ConnectDialog, HomeDialog, StashDialog, ThinkDialog } from "./dialogs";
import type { BranchSeed } from "./dialogs";
import { Conversation } from "./Conversation";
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
  const branchSeed = signal<BranchSeed | null>(null);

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
      onNavigate={onNavigate}
    />
  );

  return (
    <View class="flex-1 flex-row bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <If when={!compact() && !sidebarHidden()}>
        <View class="bg-sidebar border-r border-rule" style={{ width: sidebarWidth }}>
          {sidebar()}
        </View>
      </If>

      <View class="flex-1 min-w-0 flex-col bg-background">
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
          />
          <If when={!compact() && rightOpen()}>
            <View style={{ width: rightWidth }}>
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
        accessibilityLabel="分支与暂存"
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
    </View>
  );
}
