import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { ResizablePanel, ResizablePanelGroup } from "nsh-ui";
import { Glyph, IconButton, Press } from "../atoms";
import { transitionStyle } from "../motion";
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
  reorderPanel,
  setSplitSizes,
  splitLeaf,
  type DockLeaf,
  type DockNode,
  type DockPanel,
  type DockSplit,
} from "../../runtime/dock";
import type { FoveaStore } from "../../store";

function panelLabel(panel: DockPanel): string {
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

function panelGlyph(panel: DockPanel): string {
  return panel === "overview" ? "◫" : panel === "files" ? "folder" : panel === "git" ? "⑃" : panel === "terminal" ? ">_" : "▣";
}

function panelContent(store: FoveaStore, panel: DockPanel, props: { visible: boolean; onOpenInstruction?: (id: string) => void }) {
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
  width: () => number;
  height: () => number;
  onOpenInstruction?: (id: string) => void;
  onActivate: (leafId: string, panel: DockPanel) => void;
  onClose: (panel: DockPanel) => void;
  onSplit: (leafId: string, direction: DockSplit["direction"]) => void;
  onAdd: (leafId: string, panel: DockPanel) => void;
  onMove: (value: unknown, toLeafId: string, targetPanel?: DockPanel) => void;
  onReorder: (leafId: string, panel: DockPanel, index: number) => void;
  onMaximize: (leafId: string) => void;
  onFocusLeaf: (leafId: string) => void;
  focusedLeaf: () => string | null;
  canClose: (panel: DockPanel) => boolean;
  onSizes: (splitId: string, sizes: number[]) => void;
  maximized: () => string | null;
}

function DockLeafView(props: { leaf: () => DockLeaf; store: FoveaStore; callbacks: DockCallbacks }) {
  const leaf = props.leaf;
  const cb = props.callbacks;
  const addOpen = signal(false);
  const missing = () => {
    const current = leaf();
    return (["overview", "files", "git", "terminal", "preview"] as const).filter((panel) => !current.panels.includes(panel));
  };
  return (
    <View
      testID={`dock-leaf-${leaf().id}`}
      class="flex-1 min-h-0 min-w-0 flex-col bg-canvas"
      style={{ opacity: cb.focusedLeaf() && cb.focusedLeaf() !== leaf().id ? 0.55 : 1, ...transitionStyle("opacity", "normal") }}
      onFocusIn={() => cb.onFocusLeaf(leaf().id)}
      canDrop={(value) => {
        const drag = decodeDrag(value);
        return drag !== null && !leaf().panels.includes(drag.panel);
      }}
      onDrop={({ value }) => cb.onMove(value, leaf().id)}
    >
      <View class="h-[38px] shrink-0 flex-row items-center gap-[2px] px-[6px] border-b border-rule-soft">
        <Scroll horizontal class="flex-1 min-w-0 h-[32px]" contentClass="flex-row items-center gap-[1px]">
          <Each of={leaf().panels} key={(panel) => panel}>
            {(panel, index) => (
              <View
                class={`shrink-0 flex-row items-center rounded-(--radius-control) border ${
                  leaf().active === panel() ? "border-rule bg-card" : "border-transparent"
                }`}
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
                <Press
                  row
                  testID={`right-tab-${panel()}`}
                  label={panelLabel(panel())}
                  selected={leaf().active === panel()}
                  onPress={() => cb.onActivate(leaf().id, panel())}
                  class="h-[28px] px-[7px] gap-[4px]"
                >
                  <If when={cb.width() >= 520 || leaf().active === panel()}>
                    <Glyph mark={panelGlyph(panel())} />
                  </If>
                  <Text class={`text-(--size-caption) ${leaf().active === panel() ? "text-ink" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
                    {panelLabel(panel())}
                  </Text>
                </Press>
                <Press
                  testID={`dock-close-${panel()}`}
                  label={t("common.close")}
                  disabled={!cb.canClose(panel())}
                  onPress={() => cb.onClose(panel())}
                  class="w-[20px] h-[22px] shrink-0"
                >
                  <Glyph mark="×" />
                </Press>
              </View>
            )}
          </Each>
        </Scroll>
        <IconButton small testID={`dock-add-${leaf().id}`} mark="＋" label={t("dock.add")} onPress={() => addOpen.set(!addOpen())} />
        <IconButton small testID={`dock-split-h-${leaf().id}`} mark="◫" label={t("dock.splitRight")} disabled={leaf().panels.length < 2} onPress={() => cb.onSplit(leaf().id, "horizontal")} />
        <IconButton small testID={`dock-split-v-${leaf().id}`} mark="▤" label={t("dock.splitDown")} disabled={leaf().panels.length < 2} onPress={() => cb.onSplit(leaf().id, "vertical")} />
        <IconButton small testID={`dock-max-${leaf().id}`} mark={cb.maximized() === leaf().id ? "shrink" : "expand"} label={t("dock.maximize")} onPress={() => cb.onMaximize(leaf().id)} />
      </View>
      <If when={addOpen()}>
        <View testID="dock-add-menu" class="shrink-0 flex-row flex-wrap items-center gap-[4px] px-[8px] py-[6px] border-b border-rule-soft bg-surface">
          <Each of={missing()} key={(panel) => panel}>
            {(panel) => (
              <Press
                testID={`dock-add-${panel()}`}
                row
                label={panelLabel(panel())}
                onPress={() => {
                  cb.onAdd(leaf().id, panel());
                  addOpen.set(false);
                }}
                class="h-[26px] px-[7px] gap-[4px] rounded-(--radius-control) border border-rule-soft bg-card"
              >
                <Glyph mark={panelGlyph(panel())} />
                <Text class="text-(--size-caption) text-ink">{panelLabel(panel())}</Text>
              </Press>
            )}
          </Each>
          <IconButton small mark="×" label={t("common.close")} onPress={() => addOpen.set(false)} />
        </View>
      </If>
      <View class="flex-1 min-h-0">
        <If
          when={leaf().active !== null}
          else={
            <View testID="dock-empty" class="flex-1 items-center justify-center gap-[8px] px-[16px]">
              <Glyph mark="file" />
              <Text class="text-(--size-label) text-subtle">{t("dock.empty")}</Text>
              <Press row primary testID="dock-empty-add" label={t("dock.add")} onPress={() => addOpen.set(true)} class="h-[28px] px-[10px]">
                <Text class="text-(--size-caption) text-background">{t("dock.add")}</Text>
              </Press>
            </View>
          }
        >
          {panelContent(props.store, leaf().active as DockPanel, { visible: cb.visible, onOpenInstruction: cb.onOpenInstruction })}
        </If>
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
  width: () => number;
  onOpenInstruction?: (id: string) => void;
}) {
  const store = props.store;
  const tree = () => store.dockLayout();
  const measured = signal({ width: 0, height: 0 });
  const availableWidth = () => Math.max(props.width(), measured().width);
  const availableHeight = () => measured().height;
  const maximized = signal<string | null>(null);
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
    const id = maximized();
    if (id && !findLeaf(tree(), id)) maximized.set(null);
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
    width: availableWidth,
    height: availableHeight,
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
      if (focusedLeaf() && !findLeaf(finalTree, focusedLeaf()!)) focusedLeaf.set(leaves(finalTree)[0]?.id ?? null);
      if (store.rightTab() === panel) store.rightTab.set(previous ?? leaves(finalTree)[0]?.active ?? "overview");
    },
    onSplit: (leafId, direction) => {
      if (!(direction === "horizontal" ? availableWidth() >= 640 : availableHeight() >= 420)) return;
      const next = splitLeaf(tree(), leafId, direction);
      if (next !== tree()) {
        update(next);
        focusedLeaf.set(leaves(next).at(-1)?.id ?? null);
      }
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
    onMaximize: (leafId) => maximized.set(maximized() === leafId ? null : leafId),
    onFocusLeaf: (leafId) => focusedLeaf.set(leafId),
    focusedLeaf,
    canClose: () => leaves(tree()).reduce((count, leaf) => count + leaf.panels.length, 0) > 1,
    onSizes: (splitId, sizes) => update(setSplitSizes(tree(), splitId, sizes)),
    maximized,
  };
  const maximizedLeaf = () => {
    const id = maximized();
    return id ? findLeaf(tree(), id) : null;
  };
  return (
    <View testID={tree().kind === "split" ? "workspace-dock-split" : "workspace-dock"} onLayout={({ bounds }) => measured.set({ width: bounds.size.width, height: bounds.size.height })} class="flex-1 min-h-0 min-w-0">
      <If
        when={maximizedLeaf() !== null}
        else={<DockNodeView node={tree} store={store} callbacks={callbacks} />}
      >
        <DockLeafView leaf={() => maximizedLeaf() as DockLeaf} store={store} callbacks={callbacks} />
      </If>
    </View>
  );
}

