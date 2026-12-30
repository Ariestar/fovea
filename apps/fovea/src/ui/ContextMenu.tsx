import type { Point } from "nsh";
import { t } from "nsh/i18n";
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
  onCopy: () => void;
  onForkMessage: () => void;
  onBlankBranch: () => void;
  onPark: () => void;
}
export function messageMenuItems(options: MessageMenuOptions): (MenuItem | false)[] {
  return [
    { label: t("menu.copyMessage"), onSelect: options.onCopy },
    options.canBranch && { type: "separator" as const },
    options.canBranch && {
      label: t("menu.forkMessage"),
      onSelect: options.onForkMessage,
    },
    options.canBranch && {
      label: t("menu.blankFork"),
      onSelect: options.onBlankBranch,
    },
    options.canBranch && { type: "separator" as const },
    { label: t("menu.park"), onSelect: options.onPark },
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

export interface WorkspaceMenuOptions {
  at?: Point;
  canEdit: boolean;
  onOpen: () => void;
  onCopyPath: () => void;
  onRename: () => void;
  onDelete: () => void;
  onNewFile?: () => void;
  stage?: { staged: boolean; onToggle: () => void };
}

/** Native file context menu for the workspace explorer. */
export function openWorkspaceMenu(options: WorkspaceMenuOptions): void {
  const items: MenuItem[] = [
    ...(options.onNewFile
      ? [{ label: t("workspace.newFileHere"), onSelect: options.onNewFile }]
      : [{ label: t("workspace.open"), onSelect: options.onOpen }]),
    { label: t("menu.copyPath"), onSelect: options.onCopyPath },
    ...(options.stage
      ? [
          {
            label: options.stage.staged ? t("workspace.unstageShort") : t("workspace.stageShort"),
            onSelect: options.stage.onToggle,
          },
        ]
      : []),
    ...(options.canEdit
      ? [
          { type: "separator" as const },
          { label: t("workspace.rename"), onSelect: options.onRename },
          { label: t("common.delete"), onSelect: options.onDelete },
        ]
      : []),
  ];
  void Menu.popup(items, options.at).catch(() => {
    // Menus are unavailable off desktop platforms; the file action buttons remain reachable.
  });
}
