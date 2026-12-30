import { expect, test } from "nsh/test";
import { setLocale } from "nsh/i18n";
import {
  FORK_DRAG_DISTANCE,
  FORK_DRAG_SLOP,
  isForkDrag,
  messageMenuItems,
} from "./ContextMenu";

setLocale("zh-CN");

test("right-drag arms only past the horizontal threshold with little vertical drift", () => {
  expect(FORK_DRAG_DISTANCE).toBe(48);
  expect(FORK_DRAG_SLOP).toBe(32);
  expect(isForkDrag({ x: 100, y: 100 }, { x: 100 + FORK_DRAG_DISTANCE, y: 100 })).toBe(true);
  expect(isForkDrag({ x: 100, y: 100 }, { x: 100 + FORK_DRAG_DISTANCE - 1, y: 100 })).toBe(false);
  expect(isForkDrag({ x: 100, y: 100 }, { x: 180, y: 100 + FORK_DRAG_SLOP + 1 })).toBe(false);
  expect(isForkDrag({ x: 100, y: 100 }, { x: 180, y: 100 - FORK_DRAG_SLOP })).toBe(true);
  // Moving left or drifting far diagonally never arms.
  expect(isForkDrag({ x: 100, y: 100 }, { x: 30, y: 100 })).toBe(false);
  expect(isForkDrag({ x: 100, y: 100 }, { x: 300, y: 180 })).toBe(false);
});

test("message menu offers fork, blank branch and Park, with branching disabled offline", () => {
  const calls: string[] = [];
  const online = messageMenuItems({
    canBranch: true,
    onCopy: () => calls.push("copy"),
    onForkMessage: () => calls.push("fork"),
    onBlankBranch: () => calls.push("blank"),
    onPark: () => calls.push("park"),
  }).filter((item) => item !== false) as Array<Record<string, any>>;
  expect(online.filter((item) => item.type !== "separator").map((item) => item.label)).toEqual([
    "复制消息",
    "从此消息分出子 Agent",
    "新建空白子分支",
    "Park a thought",
  ]);
  for (const item of online) {
    if (typeof item.onSelect === "function") item.onSelect();
  }
  expect(calls).toEqual(["copy", "fork", "blank", "park"]);

  const offline = messageMenuItems({
    canBranch: false,
    onCopy: () => calls.push("copy"),
    onForkMessage: () => calls.push("fork"),
    onBlankBranch: () => calls.push("blank"),
    onPark: () => calls.push("park"),
  }).filter((item) => item !== false) as Array<Record<string, any>>;
  expect(offline.map((item) => item.label)).toEqual(["复制消息", "Park a thought"]);
});
