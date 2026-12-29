import type { Point } from "nsh";
import { Menu } from "nsh/desktop";
import type { MenuItem } from "nsh/desktop";
/** Right-button drag distance (and vertical slop) that arms a fork. */
export const FORK_DRAG_DISTANCE = 48;
export const FORK_DRAG_SLOP = 32;
export interface DragPoint {
  x: number;
  y: number;
}
/** True once a right-button drag has moved clearly right without drifting far vertically. */
export function isForkDrag(start: DragPoint, current: DragPoint): boolean {
  const dx = current.x - start.x;
  const dy = current.y - start.y;
  return dx >= FORK_DRAG_DISTANCE && Math.abs(dy) <= FORK_DRAG_SLOP;
}
export interface MessageMenuOptions {
  /** Where the pointer asked for the menu; omitted for keyboard invocation. */
  at?: Point;
  /** Offline or with no open conversation, branch creation is disabled. */
  canBranch: boolean;
  onForkMessage: () => void;
  onBlankBranch: () => void;
  onPark: () => void;
}
export function messageMenuItems(options: MessageMenuOptions): (MenuItem | false)[] {
  return [
    options.canBranch && {
      label: "从此消息分出子 Agent",
      onSelect: options.onForkMessage,
    },
    options.canBranch && {
      label: "新建空白子分支",
      onSelect: options.onBlankBranch,
    },
    options.canBranch && { type: "separator" as const },
    { label: "Park a thought", onSelect: options.onPark },
  ];
}
/** Opens the native context menu for one message, at the pointer or keyboard focus. */
export function openMessageMenu(options: MessageMenuOptions): void {
  const items = messageMenuItems(options).filter(
    (item): item is MenuItem => item !== false,
  );
  void Menu.popup(items, options.at).catch(() => {
    // Menus are unavailable off desktop platforms; the actions stay reachable
    // through the message's keyboard-accessible context menu / composer.
  });
}
