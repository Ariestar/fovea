import { batch, effect, keymap, signal, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { ResizablePanel, ResizablePanelGroup, Tabs, TabsList, TabsTrigger, TabsClose } from "nsh-ui";
import { Glyph, hint, IconButton, Press } from "../atoms";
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
  closeLeaf,
  closePanel,
  dockPanels,
  findLeaf,
  findPanelLeaf,
  isDockPanel,
  leaves,
  movePanel,
  movePanelRelative,
  movePanelToSplit,
  reorderPanel,
  restoreClosedPanel,
  setSplitSizes,
  type ClosedDockPanel,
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

export function DockPanelContent(
  store: FoveaStore,
  panel: DockPanel,
  props: { visible: boolean; active?: () => boolean },
) {
  if (panel === "overview") return <OverviewTab store={store} />;
  if (panel === "files") return <FilesTab store={store} active={() => props.active ? props.active() : props.visible} />;
  if (panel === "git") return <GitTab store={store} />;
  if (panel === "terminal") return <TerminalTab store={store} />;
  return <PreviewTab store={store} />;
}

function encodeDrag(leafId: string, panel: DockPanel): string {
  return `dock:${leafId}:${panel}`;
}

function decodeDrag(value: unknown): { leafId: string; panel: DockPanel } | null {
  if (typeof value !== "string" || !value.startsWith("dock:")) return null;
  const parts = value.slice(5).split(":");
  if (parts.length !== 2 || !parts[0] || !isDockPanel(parts[1])) return null;
  return { leafId: parts[0], panel: parts[1] };
}

const splitEdges = ["left", "right", "top", "bottom"] as const;
type SplitEdge = (typeof splitEdges)[number];
type DragPreview = SplitEdge | "center";

function splitDirection(edge: SplitEdge): DockSplit["direction"] {
  return edge === "left" || edge === "right" ? "horizontal" : "vertical";
}

function splitBefore(edge: SplitEdge): boolean {
  return edge === "left" || edge === "top";
}

interface DockCallbacks {
  visible: boolean;
  canSplit: (direction: DockSplit["direction"]) => boolean;
  onActivate: (leafId: string, panel: DockPanel) => void;
  onClose: (panel: DockPanel) => void;
  canDropSplit: (value: unknown, targetLeafId: string) => boolean;
  onDropSplit: (value: unknown, targetLeafId: string, direction: DockSplit["direction"], before: boolean) => void;
  onAdd: (leafId: string, panel: DockPanel) => void;
  onMove: (value: unknown, toLeafId: string, targetPanel?: DockPanel, after?: boolean) => void;
  onReorder: (leafId: string, panel: DockPanel, index: number) => void;
  onMaximize: (panel: DockPanel) => void;
  onFocusLeaf: (leafId: string) => void;
  focusedLeaf: () => string | null;
  isActiveLeaf: (leafId: string) => boolean;
  isPrimaryLeaf: (leafId: string) => boolean;
  follow: (leafId: string) => boolean;
  onToggleFollow: (leafId: string, value: boolean) => void;
  canClose: (panel: DockPanel) => boolean;
  canCloseLeaf: (leafId: string) => boolean;
  onCloseLeaf: (leafId: string) => void;
  onSizes: (splitId: string, sizes: number[]) => void;
}

function DockLeafView(props: { leaf: () => DockLeaf; store: FoveaStore; callbacks: DockCallbacks }) {
  const leaf = props.leaf;
  const cb = props.callbacks;
  const addOpen = signal(false);
  const leafWidth = signal(0);
  const dragPreview = signal<DragPreview | null>(null);
  const tabDrop = signal<{ panel: DockPanel; after: boolean } | null>(null);
  const missing = () => dockPanels.filter((panel) => !leaf().panels.includes(panel));
  const following = () => cb.follow(leaf().id);
  const primary = () => cb.isPrimaryLeaf(leaf().id);
  const edgeAt = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) => {
    const distances = [x, width - x, y, height - y];
    const nearest = Math.min(...distances);
    return nearest <= 20 ? splitEdges[distances.indexOf(nearest)] : null;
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
      onMouseUp={() => cb.onFocusLeaf(leaf().id)}
    >
      <View class="h-10 shrink-0 flex-row items-center gap-1 border-b border-rule-soft px-2">
        <Tabs class="flex-1 min-w-0" value={leaf().active}
          onChange={({ value }) => cb.onActivate(leaf().id, value as DockPanel)}>
          <TabsList variant="line" size="sm" overflow="scroll" class="w-full" accessibilityLabel={t("workspace.title")}>
            <Each of={leaf().panels} key={(panel) => panel}>
              {(panel, index) => {
                const dropAfter = () => {
                  const target = tabDrop();
                  return target?.panel === panel() ? target.after : null;
                };
                return (
                  <View
                    class="shrink-0 relative rounded-(--radius-control) data-dragging:opacity-50 data-drag-over:bg-selection"
                    dragValue={encodeDrag(leaf().id, panel())}
                    canDrop={(value) => {
                      const drag = decodeDrag(value);
                      return drag !== null && drag.panel !== panel();
                    }}
                    onDragOver={(event) => {
                      if (!decodeDrag(event.value)) return;
                      dragPreview.set(null);
                      tabDrop.set({ panel: panel(), after: event.x >= event.width / 2 });
                    }}
                    onDragLeave={() => {
                      if (tabDrop()?.panel === panel()) tabDrop.set(null);
                    }}
                    onDrop={(event) => {
                      const target = tabDrop();
                      const after = target?.panel === panel() ? target.after : event.x >= event.width / 2;
                      tabDrop.set(null);
                      cb.onMove(event.value, leaf().id, panel(), after);
                    }}
                    captureKeys={["alt+left", "alt+right"]}
                    onKeyDown={({ key, modifiers }) => {
                      if (!modifiers.alt || (key !== "ArrowLeft" && key !== "ArrowRight")) return;
                      const target = leaf().panels[index() + (key === "ArrowLeft" ? -1 : 1)];
                      if (target) cb.onReorder(leaf().id, panel(), leaf().panels.indexOf(target));
                    }}
                  >
                    <If when={dropAfter() === false}>
                      <View
                        testID={`dock-tab-before-${panel()}`}
                        class="absolute -left-px top-1 bottom-1 w-0.5 rounded-full bg-ring"
                        style={{ pointerEvents: "none" }}
                      />
                    </If>
                    <TabsTrigger value={panel()} testID={`right-tab-${panel()}`}
                      accessibilityLabel={dockPanelTitle(panel())}
                      onPress={(event) => {
                        if (event.clickCount === 2) cb.onMaximize(panel());
                      }}
                      onClose={() => {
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
                    <If when={dropAfter() === true}>
                      <View
                        testID={`dock-tab-after-${panel()}`}
                        class="absolute -right-px top-1 bottom-1 w-0.5 rounded-full bg-ring"
                        style={{ pointerEvents: "none" }}
                      />
                    </If>
                  </View>
                );
              }}
            </Each>
          </TabsList>
        </Tabs>
        <Press
          testID={primary() ? "right-follow-toggle" : `dock-follow-${leaf().id}`}
          label={t(following() ? "workspace.following" : "workspace.pinned")}
          tooltip={hint(t(following() ? "workspace.followingHint" : "workspace.pinnedHint"))}
          selected={following()}
          onPress={() => cb.onToggleFollow(leaf().id, !following())}
          class="h-7 shrink-0 px-1.5 gap-1 rounded-(--radius-control)"
        >
          <Glyph mark={following() ? "focus" : "bookmark"} class="text-subtle" />
          <If when={leafWidth() >= 280}>
            <Text
              testID={primary() ? "right-follow-label" : `dock-follow-label-${leaf().id}`}
              class="text-(--size-caption) text-subtle"
            >
              {t(following() ? "workspace.following" : "workspace.pinned")}
            </Text>
          </If>
        </Press>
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
                  addOpen.set(false);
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
          if (edge && cb.canSplit(splitDirection(edge))) {
            dragPreview.set(edge);
            return;
          }
          const drag = decodeDrag(event.value);
          dragPreview.set(drag && drag.leafId !== leaf().id ? "center" : null);
        }}
        onDragLeave={() => {
          dragPreview.set(null);
          tabDrop.set(null);
        }}
        onDrop={(event) => {
          const edge = edgeAt(event);
          dragPreview.set(null);
          if (edge) {
            const direction = splitDirection(edge);
            if (cb.canSplit(direction)) {
              cb.onDropSplit(event.value, leaf().id, direction, splitBefore(edge));
              return;
            }
          }
          const drag = decodeDrag(event.value);
          if (drag && drag.leafId !== leaf().id) cb.onMove(event.value, leaf().id);
        }}>
        <If
          when={leaf().active !== null}
          else={
            <EmptyState
              testID="dock-empty"
              mark="file"
              title={t("dock.empty")}
              action={
                <View class="flex-row items-center gap-2">
                  <Press variant="primary" testID="dock-empty-add" label={t("dock.add")} onPress={() => addOpen.set(true)}>
                    <Text class="text-(--size-label) font-medium">{t("dock.add")}</Text>
                  </Press>
                  <If when={cb.canCloseLeaf(leaf().id)}>
                    <Press
                      variant="outline"
                      testID={`dock-close-empty-${leaf().id}`}
                      label={t("dock.closeEmpty")}
                      onPress={() => cb.onCloseLeaf(leaf().id)}
                    >
                      <Text class="text-(--size-label) font-medium">{t("dock.closeEmpty")}</Text>
                    </Press>
                  </If>
                </View>
              }
            />
          }
        >
          {DockPanelContent(props.store, leaf().active as DockPanel, {
            visible: cb.visible,
            active: () => cb.visible && cb.isActiveLeaf(leaf().id),
          })}
        </If>
        <If when={dragPreview() !== null}>
          <View
            testID={`dock-preview-${leaf().id}`}
            class={`absolute rounded-(--radius-control) border ${
              dragPreview() === "center" ? "border-ring/50 bg-ring/5" : "border-ring/70 bg-ring/10"
            }`}
            style={{
              ...(dragPreview() === "left" ? { left: 0, top: 0, bottom: 0, width: "50%" } : {}),
              ...(dragPreview() === "right" ? { right: 0, top: 0, bottom: 0, width: "50%" } : {}),
              ...(dragPreview() === "top" ? { top: 0, left: 0, right: 0, height: "50%" } : {}),
              ...(dragPreview() === "bottom" ? { bottom: 0, left: 0, right: 0, height: "50%" } : {}),
              ...(dragPreview() === "center" ? { top: 0, right: 0, bottom: 0, left: 0 } : {}),
              pointerEvents: "none",
            }}
          />
        </If>
        <Each of={splitEdges} key={(edge) => edge}>
          {(edge) => (
            <View
              testID={`dock-drop-${edge()}-${leaf().id}`}
              class={dragPreview() === edge() ? "bg-ring/60" : "bg-transparent"}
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

function createDockSession(store: FoveaStore) {
  return {
    focusedLeaf: signal<string | null>(null),
    history: new Map<string, DockPanel[]>(),
    closed: [] as ClosedDockPanel[],
  };
}

type DockSession = ReturnType<typeof createDockSession>;
const dockSessions = new WeakMap<FoveaStore, DockSession>();

function dockSession(store: FoveaStore): DockSession {
  let session = dockSessions.get(store);
  if (!session) {
    session = createDockSession(store);
    dockSessions.set(store, session);
  }
  return session;
}

export function DockWorkspace(props: {
  store: FoveaStore;
  visible: boolean;
}) {
  const store = props.store;
  const session = dockSession(store);
  const tree = () => store.dockLayout();
  const focusedLeaf = session.focusedLeaf;
  const history = session.history;
  const closed = session.closed;
  const measured = signal({ width: 0, height: 0 });
  const availableWidth = () => measured().width;
  const availableHeight = () => measured().height;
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
    if (focused && !findLeaf(tree(), focused)) {
      focusedLeaf.set(leaves(tree())[0]?.id ?? null);
    }
  });
  const activeLeafId = (): string | null => {
    const focused = focusedLeaf();
    if (focused && findLeaf(tree(), focused)) return focused;
    return leaves(tree())[0]?.id ?? null;
  };
  const followFor = (leafId: string) =>
    !store.preferences.pinnedPanes().includes(`${store.activeDockLayoutId()}:${leafId}`);
  const setLeafFollow = (leafId: string, value: boolean) => store.preferences.setPaneFollow(leafId, value);
  effect(() => {
    if (!props.visible) return;
    const messageId = store.lastFocusedMessageId();
    const overview = findPanelLeaf(tree(), "overview");
    if (!messageId || !overview || !followFor(overview.id)) return;
    const run = store.persistedRunsFor().find((item) => item.userMessageId === messageId || item.assistantMessageId === messageId);
    if (!run || store.workbench.workspaceDirty()) return;
    untracked(() => {
      if (store.evidenceRunId() === run.id) return;
      store.followMessageEvidence(messageId);
      if (overview.active !== "overview") store.rightTab.set("overview");
    });
  });
  const totalPanels = () => leaves(tree()).reduce((count, leaf) => count + leaf.panels.length, 0);
  const canClosePanel = (panel: DockPanel) => findPanelLeaf(tree(), panel) !== null && totalPanels() > 1;
  const focusLeaf = (leafId: string) => {
    const leaf = findLeaf(tree(), leafId);
    if (!leaf) return;
    focusedLeaf.set(leafId);
    if (leaf.active && store.rightTab() !== leaf.active) store.rightTab.set(leaf.active);
  };
  const update = (next: DockNode) => store.setDockLayout(next);
  const onMove = (value: unknown, toLeafId: string, targetPanel?: DockPanel, after = false) => {
    const drag = decodeDrag(value);
    if (!drag) return;
    const current = tree();
    const source = findLeaf(current, drag.leafId);
    const target = findLeaf(current, toLeafId);
    if (!source || !target || !source.panels.includes(drag.panel)) return;
    if (drag.leafId === toLeafId) {
      if (!targetPanel || targetPanel === drag.panel) return;
      const next = movePanelRelative(current, drag.panel, drag.leafId, toLeafId, targetPanel, after);
      if (next === current) return;
      batch(() => {
        update(next);
        store.rightTab.set(drag.panel);
        focusedLeaf.set(toLeafId);
      });
      return;
    }
    const next = targetPanel && targetPanel !== drag.panel
      ? movePanelRelative(current, drag.panel, drag.leafId, toLeafId, targetPanel, after)
      : movePanel(current, drag.panel, drag.leafId, toLeafId);
    if (next === current) return;
    batch(() => {
      update(next);
      store.rightTab.set(drag.panel);
      focusedLeaf.set(toLeafId);
    });
  };
  const closePanelAt = (panel: DockPanel) => {
    const beforeTree = tree();
    const oldLeaf = findPanelLeaf(beforeTree, panel);
    if (!oldLeaf || !canClosePanel(panel)) return;
    const index = oldLeaf.panels.indexOf(panel);
    const next = closePanel(beforeTree, panel);
    const remaining = findLeaf(next, oldLeaf.id);
    const previous = remaining && oldLeaf.active === panel ? recall(oldLeaf.id, remaining.panels) : null;
    const finalTree = remaining && previous ? activatePanel(next, remaining.id, previous) : next;
    closed.push({ panel, leafId: oldLeaf.id, index, before: beforeTree, after: finalTree });
    if (closed.length > 20) closed.shift();
    if (store.maximizedDock() === panel) store.maximizedDock.set(null);
    const currentFocus = focusedLeaf();
    const nextFocus = currentFocus && !findLeaf(finalTree, currentFocus)
      ? leaves(finalTree)[0]?.id ?? null
      : currentFocus;
    const focusedNode = nextFocus ? findLeaf(finalTree, nextFocus) : null;
    let nextActive: DockPanel | null = store.rightTab();
    if (nextActive === panel) {
      nextActive = previous ?? focusedNode?.active ?? leaves(finalTree)[0]?.active ?? null;
    }
    batch(() => {
      if (nextActive) store.rightTab.set(nextActive);
      update(finalTree);
      focusedLeaf.set(nextFocus);
    });
  };
  const restoreLastClosed = () => {
    while (closed.length > 0) {
      const entry = closed.pop();
      if (!entry) return;
      const current = tree();
      const existing = findPanelLeaf(current, entry.panel);
      const next = existing
        ? existing.active === entry.panel ? current : activatePanel(current, existing.id, entry.panel)
        : restoreClosedPanel(current, entry);
      const owner = findPanelLeaf(next, entry.panel);
      batch(() => {
        if (next !== current) update(next);
        if (store.rightTab() !== entry.panel) store.rightTab.set(entry.panel);
        if (owner) focusedLeaf.set(owner.id);
      });
      return;
    }
  };
  const callbacks: DockCallbacks = {
    visible: props.visible,
    canSplit: (direction) => direction === "horizontal" ? availableWidth() >= 640 : availableHeight() >= 420,
    onActivate: (leafId, panel) => {
      const current = tree();
      const old = findLeaf(current, leafId);
      if (!old) return;
      if (old.active !== panel) remember(leafId, old.active);
      batch(() => {
        focusedLeaf.set(leafId);
        update(activatePanel(current, leafId, panel));
        if (store.rightTab() !== panel) store.rightTab.set(panel);
      });
    },
    onClose: closePanelAt,
    canDropSplit: (value, targetLeafId) => {
      const drag = decodeDrag(value);
      if (!drag) return false;
      const current = tree();
      const source = findLeaf(current, drag.leafId);
      if (!source || !source.panels.includes(drag.panel)) return false;
      if (drag.leafId === targetLeafId) return source.panels.length > 1;
      return findLeaf(current, targetLeafId) !== null;
    },
    onDropSplit: (value, targetLeafId, direction, before) => {
      const drag = decodeDrag(value);
      if (!drag || !callbacks.canSplit(direction)) return;
      const current = tree();
      const next = movePanelToSplit(current, drag.panel, drag.leafId, targetLeafId, direction, before);
      if (next === current) return;
      const owner = findPanelLeaf(next, drag.panel);
      batch(() => {
        update(next);
        store.rightTab.set(drag.panel);
        focusedLeaf.set(owner?.id ?? targetLeafId);
      });
    },
    onAdd: (leafId, panel) => {
      const current = tree();
      const next = addPanel(current, leafId, panel);
      const owner = findPanelLeaf(next, panel);
      batch(() => {
        update(next);
        store.rightTab.set(panel);
        focusedLeaf.set(owner?.id ?? leafId);
      });
    },
    onMove: (value, toLeafId, targetPanel, after) => {
      onMove(value, toLeafId, targetPanel, after);
    },
    onReorder: (leafId, panel, index) => {
      const current = tree();
      const next = reorderPanel(current, leafId, panel, index);
      if (next === current) return;
      batch(() => {
        update(next);
        store.rightTab.set(panel);
        focusedLeaf.set(leafId);
      });
    },
    onMaximize: (panel) => store.maximizedDock.set(store.maximizedDock() === panel ? null : panel),
    onFocusLeaf: focusLeaf,
    focusedLeaf,
    isActiveLeaf: (leafId) => activeLeafId() === leafId,
    isPrimaryLeaf: (leafId) => leaves(tree())[0]?.id === leafId,
    follow: followFor,
    onToggleFollow: setLeafFollow,
    canClose: canClosePanel,
    canCloseLeaf: (leafId) => leaves(tree()).length > 1 && findLeaf(tree(), leafId) !== null,
    onCloseLeaf: (leafId) => {
      const current = tree();
      if (leaves(current).length <= 1) return;
      const next = closeLeaf(current, leafId);
      const currentFocus = focusedLeaf();
      const nextFocus = currentFocus === leafId ? leaves(next)[0]?.id ?? null : currentFocus;
      const requested = store.rightTab();
      const nextActive = findPanelLeaf(next, requested) ? requested : leaves(next)[0]?.active ?? null;
      batch(() => {
        if (nextActive) store.rightTab.set(nextActive);
        update(next);
        focusedLeaf.set(nextFocus);
      });
    },
    onSizes: (splitId, sizes) => update(setSplitSizes(tree(), splitId, sizes)),
  };
  keymap.bind(
    {
      "mod+w": () => {
        if (!props.visible) return;
        const leafId = activeLeafId();
        const leaf = (leafId ? findLeaf(tree(), leafId) : null) ?? leaves(tree()).find((item) => item.active !== null) ?? null;
        if (leaf?.active) closePanelAt(leaf.active);
      },
      "mod+shift+t": () => {
        if (!props.visible) return;
        restoreLastClosed();
      },
    },
    { when: "notEditing" },
  );
  return (
    <View testID={tree().kind === "split" ? "workspace-dock-split" : "workspace-dock"} onLayout={({ bounds }) => measured.set({ width: bounds.size.width, height: bounds.size.height })} class="flex-1 min-h-0 min-w-0">
      <DockNodeView node={tree} store={store} callbacks={callbacks} />
    </View>
  );
}
