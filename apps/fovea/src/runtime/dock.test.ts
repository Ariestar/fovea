import { expect, test } from "nsh/test";
import {
  activatePanel,
  addPanel,
  closePanel,
  closeLeaf,
  collapseDock,
  defaultDockLayouts,
  defaultDockTree,
  emptyDockTree,
  findLeaf,
  findPanelLeaf,
  insertPanel,
  leaves,
  movePanel,
  movePanelRelative,
  movePanelToSplit,
  normalizeDockTree,
  normalizeDockLayouts,
  removeLeaf,
  reorderPanel,
  restoreClosedPanel,
  setSplitSizes,
  splitLeaf,
} from "./dock";
import type { DockNode, DockSplit } from "./dock";

test("dock splits recursively, keeps one copy of each panel, and collapses back", () => {
  const start = defaultDockTree();
  const divided = splitLeaf(start, start.id, "horizontal");
  expect(divided.kind).toBe("split");
  expect(leaves(divided).map((leaf) => leaf.panels)).toEqual([
    ["files", "git", "terminal", "preview"],
    ["overview"],
  ]);
  const vertical = splitLeaf(divided, "dock-main", "vertical");
  expect(vertical.kind).toBe("split");
  expect(leaves(vertical).length).toBe(3);
  expect(leaves(vertical).flatMap((leaf) => leaf.panels)).toHaveLength(5);
  expect(new Set(leaves(vertical).flatMap((leaf) => leaf.panels)).size).toBe(5);
  const collapsed = collapseDock(vertical);
  expect(collapsed.kind).toBe("leaf");
  expect(leaves(collapsed)[0].panels).toHaveLength(5);
});

test("dock moves tabs between leaves, reorders, adds and closes without duplicates", () => {
  const start = defaultDockTree();
  const divided = splitLeaf(start, start.id, "horizontal");
  const [main, side] = leaves(divided);
  const moved = movePanel(divided, "git", main.id, side.id);
  expect(leaves(moved).find((leaf) => leaf.id === side.id)?.panels).toEqual(["overview", "git"]);
  expect(findPanelLeaf(moved, "git")?.id).toBe(side.id);
  const reordered = reorderPanel(moved, side.id, "git", 0);
  expect(leaves(reordered).find((leaf) => leaf.id === side.id)?.panels).toEqual(["git", "overview"]);
  const added = closePanel(reordered, "overview");
  expect(findPanelLeaf(added, "overview")).toBe(null);
  expect(addPanel(added, main.id, "overview").kind).toBe("split");
  expect(findPanelLeaf(addPanel(added, main.id, "overview"), "overview")?.active).toBe("overview");
});

test("dock normalizes invalid persisted state and stores split sizes", () => {
  expect(normalizeDockTree(null)).toEqual(defaultDockTree());
  expect(normalizeDockTree({ kind: "leaf", id: "bad", panels: ["overview", "overview"], active: "overview" }).id).toBe("dock-main");
  const start = defaultDockTree();
  const divided = splitLeaf(start, start.id, "vertical");
  const sized = setSplitSizes(divided, (divided as { id: string }).id, [120, 600]);
  expect(sized.kind === "split" && sized.sizes).toEqual([120, 600]);
  const active = activatePanel(sized, "dock-main", "terminal");
  expect(findPanelLeaf(active, "terminal")?.active).toBe("terminal");
});

test("layout documents accept user layouts and reject malformed persisted entries", () => {
  const defaults = defaultDockLayouts();
  expect(defaults).toHaveLength(1);
  expect(normalizeDockLayouts(null)).toEqual([]);
  const document = { id: "pr-review", name: "PR review", tree: splitLeaf(defaultDockTree(), "dock-main", "vertical") };
  expect(normalizeDockLayouts([document])).toEqual([document]);
  expect(normalizeDockLayouts([{ ...document, tree: { kind: "leaf", id: "bad", panels: ["overview", "overview"], active: "overview" } }])).toEqual([]);
});

test("drag split moves a tab into a new sibling pane", () => {
  const start = defaultDockTree();
  const split = movePanelToSplit(start, "git", "dock-main", "dock-main", "vertical", false);
  expect(split.kind).toBe("split");
  const nextLeaves = leaves(split);
  expect(nextLeaves.map((leaf) => leaf.panels)).toEqual([
    ["overview", "files", "terminal", "preview"],
    ["git"],
  ]);
  expect(nextLeaves[1].active).toBe("git");
  expect(movePanelToSplit(nextLeaves[1], "git", nextLeaves[1].id, nextLeaves[1].id, "vertical", false)).toBe(nextLeaves[1]);
});

test("empty leaves are pruned from persisted trees and layouts", () => {
  const start = defaultDockTree();
  const divided = splitLeaf(start, start.id, "horizontal");
  const second = leaves(divided)[1];
  const empty = splitLeaf(emptyDockTree(), "dock-main", "horizontal");
  expect(normalizeDockTree(empty).kind).toBe("leaf");
  expect(normalizeDockTree(empty)).toEqual(defaultDockTree());

  const dividedSplit = divided as DockSplit;
  const withEmptySibling: DockNode = {
    ...dividedSplit,
    children: [leaves(divided)[0], { kind: "leaf", id: second.id, panels: [], active: null }],
  };
  expect(normalizeDockTree(withEmptySibling)).toEqual(leaves(divided)[0]);
  const document = { id: "empty-pane", name: "Empty pane", tree: withEmptySibling };
  expect(normalizeDockLayouts([document])).toEqual([{ ...document, tree: leaves(divided)[0] }]);
});

test("leaf removal closes an emptied pane and collapses the parent split", () => {
  const start = defaultDockTree();
  const divided = splitLeaf(start, start.id, "horizontal");
  const [main, side] = leaves(divided);
  expect(removeLeaf(divided, side.id)).toEqual(main);
  expect(closeLeaf(divided, side.id)).toEqual(main);
  expect(findLeaf(divided, side.id)?.id).toBe(side.id);
  expect(closeLeaf(main, main.id)).toEqual(emptyDockTree());
});

test("relative tab drops place panels before or after another tab without losing order", () => {
  const start = defaultDockTree();
  expect(leaves(movePanelRelative(start, "git", start.id, start.id, "files", true))[0].panels)
    .toEqual(["overview", "files", "git", "terminal", "preview"]);
  expect(leaves(movePanelRelative(start, "overview", start.id, start.id, "git", true))[0].panels)
    .toEqual(["files", "git", "overview", "terminal", "preview"]);
  expect(leaves(movePanelRelative(start, "overview", start.id, start.id, "git", false))[0].panels)
    .toEqual(["files", "overview", "git", "terminal", "preview"]);

  const divided = splitLeaf(defaultDockTree(), "dock-main", "horizontal");
  const [main, side] = leaves(divided);
  const cross = movePanelRelative(divided, "git", main.id, side.id, "overview", true);
  expect(leaves(cross).find((leaf) => leaf.id === side.id)?.panels).toEqual(["overview", "git"]);
});

test("closed dock panels restore the exact split or fall back to the nearest leaf", () => {
  const before = splitLeaf(defaultDockTree(), "dock-main", "vertical");
  const [main, side] = leaves(before);
  const after = closePanel(before, "git");
  const entry = { panel: "git" as const, leafId: main.id, index: 1, before, after };
  const exact = restoreClosedPanel(after, entry);
  expect(leaves(exact).map((leaf) => leaf.panels)).toEqual(leaves(before).map((leaf) => leaf.panels));
  expect(findPanelLeaf(exact, "git")?.active).toBe("git");
  expect(findPanelLeaf(exact, "git")?.id).toBe(main.id);

  const resized = setSplitSizes(after, (after as { id: string }).id, [240, 360]);
  const restoredAfterChange = restoreClosedPanel(resized, entry);
  expect(leaves(restoredAfterChange).find((leaf) => leaf.id === main.id)?.panels)
    .toEqual(["files", "git", "terminal", "preview"]);

  const moved: DockNode = {
    ...(resized as DockSplit),
    children: [leaves(resized)[1], leaves(resized)[0]],
  };
  const restoredFallback = restoreClosedPanel(moved, entry);
  expect(leaves(restoredFallback).find((leaf) => leaf.id === main.id)?.panels)
    .toContain("git");
  expect(side.panels).toEqual(["overview"]);
  expect(insertPanel(moved, side.id, "git", 0)).not.toBe(moved);
});
