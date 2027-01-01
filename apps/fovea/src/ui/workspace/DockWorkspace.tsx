import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { ResizablePanel, ResizablePanelGroup, Tabs, TabsList, TabsTrigger, TabsClose } from "nsh-ui";
import { Glyph, IconButton, Press } from "../atoms";
import type { IconName } from "../atoms";
import { EmptyState } from "../system";
import { animateLayout, transitionStyle } from "../motion";
import { FilesTab } from "./FilesTab";
import { GitTab } from "./GitTab";
import { OverviewTab } from "./OverviewTab";
import { PreviewTab } from "./PreviewTab";
import { TerminalTab } from "../TerminalPanel";
import {
  activatePanel,
  addPanel,
  closePanel,
  findLeaf,
  findPanelLeaf,
  leaves,
  movePanel,
  movePanelToSplit,
  reorderPanel,
  setSplitSizes,
  type DockLeaf,
  type DockNode,
  type DockPanel,
  type DockSplit,
} from "../../runtime/dock";
import type { FoveaStore } from "../../store";

export function dockPanelTitle(panel: DockPanel): string {
  return panel === "overview"
    ? t("overview.title")
    : panel === "files"
      ? t("workspace.tabFiles")
      : panel === "git"
        ? t("workspace.tabGit")
        : panel === "terminal"
          ? t("workspace.tabTerminal")
          : t("workspace.tabPreview");
}

function panelGlyph(panel: DockPanel): IconName {
  return panel === "overview" ? "◫" : panel === "files" ? "folder" : panel === "git" ? "⑃" : panel === "terminal" ? ">_" : "▣";
}

export function DockPanelContent(store: FoveaStore, panel: DockPanel, props: { visible: boolean; onOpenInstruction?: (id: string) => void }) {
  if (panel === "overview") return <OverviewTab store={store} onOpenInstruction={props.onOpenInstruction} />;
  if (panel === "files") return <FilesTab store={store} active={() => props.visible} />;
  if (panel === "git") return <GitTab store={store} />;
  if (panel === "terminal") return <TerminalTab store={store} />;
  return <PreviewTab />;
}

function encodeDrag(leafId: string, panel: DockPanel): string {
  return `dock:${leafId}:${panel}`;
}

function decodeDrag(value: unknown): { leafId: string; panel: DockPanel } | null {
  if (typeof value !== "string" || !value.startsWith("dock:")) return null;
  const split = value.slice(5).split(":");
  if (split.length !== 2) return null;
  return { leafId: split[0], panel: split[1] as DockPanel };
}

interface DockCallbacks {
  visible: boolean;
  canSplit: (direction: DockSplit["direction"]) => boolean;
  onOpenInstruction?: (id: string) => void;
  onActivate: (leafId: string, panel: DockPanel) => void;
  onClose: (panel: DockPanel) => void;
  canDropSplit: (value: unknown, targetLeafId: string) => boolean;
  onDropSplit: (value: unknown, targetLeafId: string, direction: DockSplit["direction"], before: boolean) => void;
  onAdd: (leafId: string, panel: DockPanel) => void;
  onMove: (value: unknown, toLeafId: string, targetPanel?: DockPanel) => void;
  onReorder: (leafId: string, panel: DockPanel, index: number) => void;
  onMaximize: (panel: DockPanel) => void;
  onFocusLeaf: (leafId: string) => void;
  focusedLeaf: () => string | null;
  canClose: (panel: DockPanel) => boolean;
  onSizes: (splitId: string, sizes: number[]) => void;
}

function DockLeafView(props: { leaf: () => DockLeaf; store: FoveaStore; callbacks: DockCallbacks }) {
  const leaf = props.leaf;
  const cb = props.callbacks;
  const addOpen = signal(false);
  const leafWidth = signal(0);
  const missing = () => {
    const current = leaf();
    return (["overview", "files", "git", "terminal", "preview"] as const).filter((panel) => !current.panels.includes(panel));
  };
  const edges = ["left", "right", "top", "bottom"] as const;
  const highlight = signal<typeof edges[number] | null>(null);
  const edgeAt = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) => {
    const distances = [x, width - x, y, height - y];
    const nearest = Math.min(...distances);
    return nearest <= 20 ? edges[distances.indexOf(nearest)] : null;
  };
  const toggleAdd = () => {
    animateLayout();
    addOpen.set(!addOpen());
  };
  return (
    <View
      testID={`dock-leaf-${leaf().id}`}
      onLayout={({ bounds }) => leafWidth.set(bounds.size.width)}
      class="flex-1 min-h-0 min-w-0 flex-col bg-canvas"
      style={{ opacity: cb.focusedLeaf() && cb.focusedLeaf() !== leaf().id ? 0.75 : 1, ...transitionStyle("opacity", "normal") }}
      onFocusIn={() => cb.onFocusLeaf(leaf().id)}
    >
      <View class="h-10 shrink-0 flex-row items-center gap-1 border-b border-rule-soft px-2">
        <Tabs class="flex-1 min-w-0" value={leaf().active}
          onChange={({ value }) => cb.onActivate(leaf().id, value as DockPanel)}>
          <TabsList variant="line" size="sm" overflow="scroll" class="w-full" accessibilityLabel={t("workspace.title")}>
            <Each of={leaf().panels} key={(panel) => panel}>
              {(panel, index) => (
                <View
                  class="shrink-0 data-dragging:opacity-50 data-drag-over:bg-selection"
                  dragValue={encodeDrag(leaf().id, panel())}
                  canDrop={(value) => {
                    const drag = decodeDrag(value);
                    return drag !== null && drag.panel !== panel();
                  }}
                  onDrop={({ value }) => cb.onMove(value, leaf().id, panel())}
                  captureKeys={["alt+left", "alt+right"]}
                  onKeyDown={({ key, modifiers }) => {
                    if (!modifiers.alt || (key !== "ArrowLeft" && key !== "ArrowRight")) return;
                    const target = leaf().panels[index() + (key === "ArrowLeft" ? -1 : 1)];
                    if (target) cb.onReorder(leaf().id, panel(), leaf().panels.indexOf(target));
                  }}
                >
                  <TabsTrigger value={panel()} testID={`right-tab-${panel()}`}
                    accessibilityLabel={dockPanelTitle(panel())} onClose={() => {
                      if (cb.canClose(panel())) cb.onClose(panel());
                    }}>
                    <If when={leafWidth() >= 520}><Glyph mark={panelGlyph(panel())} /></If>
                    <Text class={`text-(--size-label) ${leaf().active === panel() ? "font-medium text-ink" : "text-muted-foreground"}`}>
                      {dockPanelTitle(panel())}
                    </Text>
                    <If when={cb.canClose(panel())}>
                      <TabsClose testID={`dock-close-${panel()}`} accessibilityLabel={`${t("common.close")} ${dockPanelTitle(panel())}`} />
                    </If>
                  </TabsTrigger>
                </View>
              )}
            </Each>
          </TabsList>
        </Tabs>
        <IconButton small testID={`dock-add-${leaf().id}`} mark="＋" label={t("dock.add")} expanded={addOpen()} disclosure disabled={!missing().length} onPress={toggleAdd} />
        <IconButton small testID={`dock-max-${leaf().id}`} mark={leaf().active && props.store.maximizedDock() === leaf().active ? "shrink" : "expand"} disabled={!leaf().active} label={t("dock.maximize")} onPress={() => { const panel = leaf().active; if (panel) cb.onMaximize(panel); }} />
      </View>
      <If when={addOpen()}>
        <View testID="dock-add-menu" class="shrink-0 flex-row flex-wrap items-center gap-2 border-b border-rule-soft bg-surface px-3 py-2">
          <Each of={missing()} key={(panel) => panel}>
            {(panel) => (
              <Press
                testID={`dock-add-${panel()}`}
                row
                label={dockPanelTitle(panel())}
                onPress={() => {
                  toggleAdd();
                  cb.onAdd(leaf().id, panel());
                }}
                variant="outline"
                size="xs"
                class="gap-1.5"
              >
                <Glyph mark={panelGlyph(panel())} />
                <Text class="text-(--size-caption) text-ink">{dockPanelTitle(panel())}</Text>
              </Press>
            )}
          </Each>
          <IconButton small mark="×" label={t("common.close")} onPress={() => addOpen.set(false)} />
        </View>
      </If>
      <View class="flex-1 min-h-0 relative"
        canDrop={(value) => cb.canDropSplit(value, leaf().id)}
        onDragOver={(event) => {
          const edge = edgeAt(event);
          highlight.set(edge && cb.canSplit(edge === "left" || edge === "right" ? "horizontal" : "vertical") ? edge : null);
        }}
        onDragLeave={() => highlight.set(null)}
        onDrop={(event) => {
          highlight.set(null);
          const edge = edgeAt(event);
          if (!edge) cb.onMove(event.value, leaf().id);
          else cb.onDropSplit(event.value, leaf().id, edge === "left" || edge === "right" ? "horizontal" : "vertical", edge === "left" || edge === "top");
        }}>
        <If
          when={leaf().active !== null}
          else={
            <EmptyState
              testID="dock-empty"
              mark="file"
              title={t("dock.empty")}
              action={
                <Press variant="primary" testID="dock-empty-add" label={t("dock.add")} onPress={() => addOpen.set(true)}>
                  <Text class="text-(--size-label) font-medium">{t("dock.add")}</Text>
                </Press>
              }
            />
          }
        >
          {DockPanelContent(props.store, leaf().active as DockPanel, { visible: cb.visible, onOpenInstruction: cb.onOpenInstruction })}
        </If>
        <Each of={edges} key={(edge) => edge}>
          {(edge) => (
            <View
              class={highlight() === edge() ? "bg-ring/40" : "bg-transparent"}
              testID={`dock-drop-${edge()}-${leaf().id}`}
              style={{
                position: "absolute",
                pointerEvents: "none",
                ...(edge() === "left" ? { left: 0, top: 0, bottom: 0, width: 10 } : {}),
                ...(edge() === "right" ? { right: 0, top: 0, bottom: 0, width: 10 } : {}),
                ...(edge() === "top" ? { top: 0, left: 0, right: 0, height: 10 } : {}),
                ...(edge() === "bottom" ? { bottom: 0, left: 0, right: 0, height: 10 } : {}),
              }}
            />
          )}
        </Each>
      </View>
    </View>
  );
}

function DockSplitView(props: { node: () => DockSplit; store: FoveaStore; callbacks: DockCallbacks }) {
  const node = props.node;
  return (
    <ResizablePanelGroup
      axis={node().direction}
      class="flex-1 min-h-0 min-w-0"
      handleAccessibilityLabel={t("dock.resize")}
      onResize={({ sizes }) => props.callbacks.onSizes(node().id, sizes)}
    >
      <Each of={node().children} key={(child) => child.id}>
        {(child, index) => (
          <ResizablePanel minSize={node().direction === "horizontal" ? 140 : 72} preferredSize={node().sizes[index()] ?? null}>
            <DockNodeView node={() => child()} store={props.store} callbacks={props.callbacks} />
          </ResizablePanel>
        )}
      </Each>
    </ResizablePanelGroup>
  );
}

function DockNodeView(props: { node: () => DockNode; store: FoveaStore; callbacks: DockCallbacks }) {
  return (
    <If
      when={props.node().kind === "split"}
      else={<DockLeafView leaf={() => props.node() as DockLeaf} store={props.store} callbacks={props.callbacks} />}
    >
      <DockSplitView node={() => props.node() as DockSplit} store={props.store} callbacks={props.callbacks} />
    </If>
  );
}

export function DockWorkspace(props: {
  store: FoveaStore;
  visible: boolean;
  onOpenInstruction?: (id: string) => void;
}) {
  const store = props.store;
  const tree = () => store.dockLayout();
  const measured = signal({ width: 0, height: 0 });
  const availableWidth = () => measured().width;
  const availableHeight = () => measured().height;
  const focusedLeaf = signal<string | null>(null);
  const history = new Map<string, DockPanel[]>();
  const remember = (leafId: string, previous: DockPanel | null) => {
    if (!previous) return;
    const stack = history.get(leafId) ?? [];
    if (stack.at(-1) !== previous) stack.push(previous);
    if (stack.length > 20) stack.shift();
    history.set(leafId, stack);
  };
  const recall = (leafId: string, panels: DockPanel[]): DockPanel | null => {
    const stack = history.get(leafId) ?? [];
    while (stack.length > 0) {
      const panel = stack.pop();
      if (panel && panels.includes(panel)) return panel;
    }
    return null;
  };
  effect(() => {
    const requested = store.rightTab();
    const current = tree();
    const found = findPanelLeaf(current, requested);
    if (!found) {
      const target = leaves(current)[0] ?? { id: "dock-main" };
      store.setDockLayout(addPanel(current, target.id, requested));
    } else if (found.active !== requested) {
      remember(found.id, found.active);
      store.setDockLayout(activatePanel(current, found.id, requested));
    }
  });
  effect(() => {
    const focused = focusedLeaf();
    if (focused && !findLeaf(tree(), focused)) focusedLeaf.set(null);
  });
  const update = (next: DockNode) => store.setDockLayout(next);
  const onMove = (value: unknown, toLeafId: string, targetPanel?: DockPanel) => {
    const drag = decodeDrag(value);
    if (!drag) return;
    const source = findLeaf(tree(), drag.leafId);
    const target = findLeaf(tree(), toLeafId);
    if (!source || !target) return;
    if (drag.leafId === toLeafId) {
      if (targetPanel && targetPanel !== drag.panel) {
        const index = target.panels.indexOf(targetPanel);
        if (index >= 0) update(reorderPanel(tree(), toLeafId, drag.panel, index));
        store.rightTab.set(drag.panel);
      }
      return;
    }
    const index = targetPanel && targetPanel !== drag.panel ? target.panels.indexOf(targetPanel) : undefined;
    update(movePanel(tree(), drag.panel, drag.leafId, toLeafId, index === -1 || index === undefined ? undefined : index));
    store.rightTab.set(drag.panel);
  };
  const callbacks: DockCallbacks = {
    visible: props.visible,
    canSplit: (direction) => direction === "horizontal" ? availableWidth() >= 640 : availableHeight() >= 420,
    onOpenInstruction: props.onOpenInstruction,
    onActivate: (leafId, panel) => {
      focusedLeaf.set(leafId);
      const old = findLeaf(tree(), leafId);
      if (old && old.active !== panel) remember(leafId, old.active);
      update(activatePanel(tree(), leafId, panel));
      if (store.rightTab() !== panel) store.rightTab.set(panel);
    },
    onClose: (panel) => {
      const oldLeaf = findPanelLeaf(tree(), panel);
      const next = closePanel(tree(), panel);
      const remaining = oldLeaf ? findLeaf(next, oldLeaf.id) : null;
      const previous = remaining && oldLeaf && oldLeaf.active === panel ? recall(oldLeaf.id, remaining.panels) : null;
      const finalTree = remaining && previous ? activatePanel(next, remaining.id, previous) : next;
      update(finalTree);
      if (store.maximizedDock() === panel) store.maximizedDock.set(null);
      if (focusedLeaf() && !findLeaf(finalTree, focusedLeaf()!)) focusedLeaf.set(leaves(finalTree)[0]?.id ?? null);
      if (store.rightTab() === panel) {
        const nextActive = previous ?? leaves(finalTree)[0]?.active ?? null;
        if (nextActive) store.rightTab.set(nextActive);
      }
    },
    canDropSplit: (value, targetLeafId) => {
      const drag = decodeDrag(value);
      if (!drag) return false;
      const source = findLeaf(tree(), drag.leafId);
      if (!source || !source.panels.includes(drag.panel)) return false;
      if (drag.leafId === targetLeafId) return source.panels.length > 1;
      return findLeaf(tree(), targetLeafId) !== null;
    },
    onDropSplit: (value, targetLeafId, direction, before) => {
      const drag = decodeDrag(value);
      if (!drag) return;
      if (!callbacks.canSplit(direction)) return;
      const next = movePanelToSplit(tree(), drag.panel, drag.leafId, targetLeafId, direction, before);
      if (next === tree()) return;
      update(next);
      focusedLeaf.set(targetLeafId);
      store.rightTab.set(drag.panel);
    },
    onAdd: (leafId, panel) => {
      focusedLeaf.set(leafId);
      update(addPanel(tree(), leafId, panel));
      store.rightTab.set(panel);
    },
    onMove: (value, toLeafId, targetPanel) => {
      onMove(value, toLeafId, targetPanel);
      focusedLeaf.set(toLeafId);
    },
    onReorder: (leafId, panel, index) => {
      update(reorderPanel(tree(), leafId, panel, index));
      store.rightTab.set(panel);
    },
    onMaximize: (panel) => store.maximizedDock.set(store.maximizedDock() === panel ? null : panel),
    onFocusLeaf: (leafId) => focusedLeaf.set(leafId),
    focusedLeaf,
    canClose: () => leaves(tree()).reduce((count, leaf) => count + leaf.panels.length, 0) > 1,
    onSizes: (splitId, sizes) => update(setSplitSizes(tree(), splitId, sizes)),
  };
  return (
    <View testID={tree().kind === "split" ? "workspace-dock-split" : "workspace-dock"} onLayout={({ bounds }) => measured.set({ width: bounds.size.width, height: bounds.size.height })} class="flex-1 min-h-0 min-w-0">
      <DockNodeView node={tree} store={store} callbacks={callbacks} />
    </View>
  );
}

