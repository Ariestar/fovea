export const dockPanels = ["overview", "files", "git", "terminal", "preview"] as const;
export type DockPanel = (typeof dockPanels)[number];

export interface DockLeaf {
  kind: "leaf";
  id: string;
  panels: DockPanel[];
  active: DockPanel | null;
}

export interface DockSplit {
  kind: "split";
  id: string;
  direction: "horizontal" | "vertical";
  children: DockNode[];
  sizes: number[];
}

export type DockNode = DockLeaf | DockSplit;

let nextDockId = 1;
function dockId(prefix: string): string {
  nextDockId += 1;
  return `${prefix}-${Date.now().toString(36)}-${nextDockId}`;
}

export function defaultDockTree(): DockLeaf {
  return { kind: "leaf", id: "dock-main", panels: [...dockPanels], active: "overview" };
}
function isPanel(value: unknown): value is DockPanel {
  return typeof value === "string" && (dockPanels as readonly string[]).includes(value);
}

/** Strict persisted-layout parser: duplicate panels and malformed trees fall back to the default. */
export function normalizeDockNode(value: unknown, depth = 0): DockNode | null {
  if (!value || typeof value !== "object" || depth > 6) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id || raw.id.length > 80) return null;
  if (raw.kind === "leaf") {
    if (!Array.isArray(raw.panels) || raw.panels.length > dockPanels.length) return null;
    const panels = raw.panels.filter(isPanel);
    if (panels.length !== raw.panels.length) return null;
    const active = raw.active === null || raw.active === undefined ? null : isPanel(raw.active) ? raw.active : null;
    if (raw.active !== null && raw.active !== undefined && !active) return null;
    if (active && !panels.includes(active)) return null;
    return { kind: "leaf", id: raw.id, panels, active: active ?? panels[0] ?? null };
  }
  if (raw.kind === "split") {
    if (raw.direction !== "horizontal" && raw.direction !== "vertical") return null;
    if (!Array.isArray(raw.children) || raw.children.length < 2 || raw.children.length > 12) return null;
    const children = raw.children.map((child) => normalizeDockNode(child, depth + 1));
    if (children.some((child) => !child)) return null;
    const sizes = Array.isArray(raw.sizes)
      ? raw.sizes.filter((size): size is number => typeof size === "number" && Number.isFinite(size) && size > 0)
      : [];
    return {
      kind: "split",
      id: raw.id,
      direction: raw.direction,
      children: children as DockNode[],
      sizes: sizes.length === raw.children.length ? sizes : [],
    };
  }
  return null;
}

export function normalizeDockTree(value: unknown): DockNode {
  const normalized = normalizeDockNode(value);
  if (!normalized) return defaultDockTree();
  const seen = new Set<DockPanel>();
  const collect = (node: DockNode): boolean => {
    if (node.kind === "leaf") {
      for (const panel of node.panels) {
        if (seen.has(panel)) return false;
        seen.add(panel);
      }
      return true;
    }
    return node.children.every(collect);
  };
  return collect(normalized) ? normalized : defaultDockTree();
}

export interface DockLayoutDocument {
  id: string;
  name: string;
  tree: DockNode;
}

export function defaultDockLayouts(): DockLayoutDocument[] {
  return [{ id: "default", name: "Default", tree: defaultDockTree() }];
}

/** Persisted layouts are user documents; malformed/duplicate entries are ignored. */
export function normalizeDockLayouts(value: unknown): DockLayoutDocument[] {
  const documents: DockLayoutDocument[] = [];
  const ids = new Set<string>();
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) {
      if (!item || typeof item !== "object") continue;
      const raw = item as Record<string, unknown>;
      if (typeof raw.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(raw.id) || ids.has(raw.id)) continue;
      const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 40) : "";
      if (!name) continue;
      const tree = normalizeDockNode(raw.tree);
      if (!tree) continue;
      const seen = new Set<DockPanel>();
      const valid = (node: DockNode): boolean => node.kind === "leaf"
        ? node.panels.every((panel) => !seen.has(panel) && Boolean(seen.add(panel)))
        : node.children.every(valid);
      if (!valid(tree)) continue;
      ids.add(raw.id);
      documents.push({ id: raw.id, name, tree });
    }
  }
  return documents;
}

export function leaves(node: DockNode): DockLeaf[] {
  return node.kind === "leaf" ? [node] : node.children.flatMap(leaves);
}

export function findLeaf(node: DockNode, id: string): DockLeaf | null {
  if (node.kind === "leaf") return node.id === id ? node : null;
  for (const child of node.children) {
    const found = findLeaf(child, id);
    if (found) return found;
  }
  return null;
}

export function findPanelLeaf(node: DockNode, panel: DockPanel): DockLeaf | null {
  if (node.kind === "leaf") return node.panels.includes(panel) ? node : null;
  for (const child of node.children) {
    const found = findPanelLeaf(child, panel);
    if (found) return found;
  }
  return null;
}

function mapLeaves(node: DockNode, fn: (leaf: DockLeaf) => DockLeaf): DockNode {
  if (node.kind === "leaf") return fn(node);
  return { ...node, children: node.children.map((child) => mapLeaves(child, fn)) };
}

export function activatePanel(tree: DockNode, leafId: string, panel: DockPanel): DockNode {
  return mapLeaves(tree, (leaf) =>
    leaf.id === leafId && leaf.panels.includes(panel) ? { ...leaf, active: panel } : leaf,
  );
}

export function reorderPanel(tree: DockNode, leafId: string, panel: DockPanel, index: number): DockNode {
  return mapLeaves(tree, (leaf) => {
    if (leaf.id !== leafId) return leaf;
    const from = leaf.panels.indexOf(panel);
    if (from < 0) return leaf;
    const panels = [...leaf.panels];
    panels.splice(from, 1);
    panels.splice(Math.max(0, Math.min(index, panels.length)), 0, panel);
    return { ...leaf, panels, active: panel };
  });
}

function pruneEmpty(node: DockNode): DockNode | null {
  if (node.kind === "leaf") return node.panels.length > 0 ? node : null;
  const children = node.children.map(pruneEmpty).filter((child): child is DockNode => child !== null);
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  const sizes = node.sizes.length === children.length ? node.sizes : [];
  return { ...node, children, sizes };
}

/**
 * Moves a panel between leaves. A drag to an empty target leaf or a split edge is handled by
 * movePanelToSplit; dragging onto another leaf appends it there.
 */
export function movePanel(
  tree: DockNode,
  panel: DockPanel,
  fromLeafId: string,
  toLeafId: string,
  index?: number,
): DockNode {
  if (fromLeafId === toLeafId) {
    const leaf = findLeaf(tree, fromLeafId);
    if (!leaf) return tree;
    const current = leaf.panels.indexOf(panel);
    const target = Math.max(0, Math.min(index ?? leaf.panels.length - 1, leaf.panels.length - 1));
    return current === target ? tree : reorderPanel(tree, fromLeafId, panel, target);
  }
  const source = findLeaf(tree, fromLeafId);
  const target = findLeaf(tree, toLeafId);
  if (!source || !target || !source.panels.includes(panel) || target.panels.includes(panel)) return tree;
  const moved = mapLeaves(tree, (leaf) => {
    if (leaf.id === fromLeafId) {
      const panels = leaf.panels.filter((item) => item !== panel);
      return { ...leaf, panels, active: leaf.active === panel ? (panels[0] ?? null) : leaf.active };
    }
    if (leaf.id === toLeafId) {
      const panels = [...leaf.panels];
      panels.splice(Math.max(0, Math.min(index ?? panels.length, panels.length)), 0, panel);
      return { ...leaf, panels, active: panel };
    }
    return leaf;
  });
  return pruneEmpty(moved) ?? { kind: "leaf", id: toLeafId, panels: [panel], active: panel };
}

/** Splits a leaf, moving its active panel into a new sibling leaf in the requested direction. */
export function splitLeaf(tree: DockNode, leafId: string, direction: DockSplit["direction"]): DockNode {
  const split = (node: DockNode): DockNode => {
    if (node.kind === "leaf") {
      if (node.id !== leafId || node.panels.length < 2) return node;
      const panel = node.active ?? node.panels[node.panels.length - 1];
      const remaining = node.panels.filter((item) => item !== panel);
      const source: DockLeaf = {
        ...node,
        panels: remaining,
        active: remaining[0] ?? null,
      };
      const target: DockLeaf = { kind: "leaf", id: dockId("dock-leaf"), panels: [panel], active: panel };
      return {
        kind: "split",
        id: dockId("dock-split"),
        direction,
        children: [source, target],
        sizes: [],
      };
    }
    const index = node.children.findIndex((child) => findLeaf(child, leafId) !== null);
    if (index < 0) return node;
    const updated = split(node.children[index]);
    if (updated === node.children[index]) return node;
    if (updated.kind === "split" && updated.direction === direction && node.direction === direction) {
      // Flatten same-axis splits so repeated splits do not create deep chains.
      const children = [...node.children];
      children.splice(index, 1, ...updated.children);
      return { ...node, children, sizes: [] };
    }
    const children = [...node.children];
    children[index] = updated;
    return { ...node, children, sizes: [] };
  };
  return split(tree);
}

/** Removes a panel from its leaf and tiles a new leaf beside `targetLeafId`. */
export function movePanelToSplit(
  tree: DockNode,
  panel: DockPanel,
  fromLeafId: string,
  targetLeafId: string,
  direction: DockSplit["direction"],
  before: boolean,
): DockNode {
  const source = findLeaf(tree, fromLeafId);
  const target = findLeaf(tree, targetLeafId);
  if (!source || !target || !source.panels.includes(panel)) return tree;
  if (fromLeafId === targetLeafId && source.panels.length < 2) return tree;
  const without = mapLeaves(tree, (leaf) => {
    if (leaf.id !== fromLeafId) return leaf;
    const panels = leaf.panels.filter((item) => item !== panel);
    return { ...leaf, panels, active: leaf.active === panel ? (panels[0] ?? null) : leaf.active };
  });
  const targetNow = findLeaf(without, targetLeafId);
  if (!targetNow || targetNow.panels.length === 0) return tree;
  const fresh: DockLeaf = { kind: "leaf", id: dockId("dock-leaf"), panels: [panel], active: panel };
  const insert = (node: DockNode): DockNode => {
    if (node.kind === "leaf") {
      if (node.id !== targetLeafId) return node;
      return {
        kind: "split",
        id: dockId("dock-split"),
        direction,
        children: before ? [fresh, node] : [node, fresh],
        sizes: [],
      };
    }
    if (node.direction === direction) {
      const index = node.children.findIndex((child) => findLeaf(child, targetLeafId) !== null);
      if (index >= 0) {
        const children = [...node.children];
        children.splice(before ? index : index + 1, 0, fresh);
        return { ...node, children, sizes: [] };
      }
    }
    return { ...node, children: node.children.map(insert) };
  };
  return pruneEmpty(insert(without)) ?? fresh;
}

export function closePanel(tree: DockNode, panel: DockPanel): DockNode {
  const removed = mapLeaves(tree, (leaf) => {
    if (!leaf.panels.includes(panel)) return leaf;
    const panels = leaf.panels.filter((item) => item !== panel);
    return { ...leaf, panels, active: leaf.active === panel ? (panels[0] ?? null) : leaf.active };
  });
  return pruneEmpty(removed) ?? { kind: "leaf", id: "dock-main", panels: [], active: null };
}

export function addPanel(tree: DockNode, leafId: string, panel: DockPanel): DockNode {
  const existing = findPanelLeaf(tree, panel);
  if (existing) return activatePanel(tree, existing.id, panel);
  const target = findLeaf(tree, leafId) ?? leaves(tree)[0];
  if (!target) return { kind: "leaf", id: leafId, panels: [panel], active: panel };
  return mapLeaves(tree, (leaf) =>
    leaf.id === target.id ? { ...leaf, panels: [...leaf.panels, panel], active: panel } : leaf,
  );
}

export function setSplitSizes(tree: DockNode, splitId: string, sizes: number[]): DockNode {
  if (tree.kind === "split") {
    const children = tree.children.map((child) => setSplitSizes(child, splitId, sizes));
    return { ...tree, children, sizes: tree.id === splitId ? sizes : tree.sizes };
  }
  return tree;
}

export function collapseDock(tree: DockNode): DockNode {
  const panels: DockPanel[] = [];
  let active: DockPanel | null = null;
  for (const leaf of leaves(tree)) {
    panels.push(...leaf.panels);
    if (leaf.active && !active) active = leaf.active;
  }
  if (panels.length === 0) return defaultDockTree();
  return { kind: "leaf", id: "dock-main", panels, active: active && panels.includes(active) ? active : panels[0] };
}

export function dockTreeHasSplit(tree: DockNode): boolean {
  return tree.kind === "split";
}
