import { expect, test } from "nsh/test";
import {
  activatePanel,
  addPanel,
  closePanel,
  collapseDock,
  defaultDockLayouts,
  defaultDockTree,
  findPanelLeaf,
  leaves,
  movePanel,
  movePanelToSplit,
  normalizeDockTree,
  normalizeDockLayouts,
  reorderPanel,
  setSplitSizes,
  splitLeaf,
} from "./dock";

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
