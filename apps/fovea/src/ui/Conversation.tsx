import { effect, List, signal, View } from "nsh";
import type { ContextMenuEvent, ListRef, MouseEvent, Point } from "nsh";
import { Composer } from "./Composer";
import { isForkDrag, openMessageMenu } from "./ContextMenu";
import { ConversationOrigin } from "./conversation/Origin";
import { RowCell } from "./conversation/RowCell";
import { buildRows } from "./conversation/rows";
import type { FoveaStore } from "../store";
import { contentMax } from "../theme";

export interface ConversationProps {
  store: FoveaStore;
  onOpenBranch: (seed: { messageId?: string } | null) => void;
  onShowEvidence: () => void;
  compact: boolean;
  /** Opens the Park panel supplied by Shell. */
  onOpenPark: () => void;
  /** Opens the Merge into parent confirmation supplied by Shell. */
  onMergeParent: () => void;
  /** Incremented by Shell when a command asks to focus the composer. */
  focusRequest: () => number;
}

interface ForkGesture {
  startX: number;
  startY: number;
  messageId: string;
  armed: boolean;
}

export function Conversation(props: ConversationProps) {
  const store = props.store;
  let listRef: ListRef | null = null;
  let restoredKey: string | null = null;
  let gesture: ForkGesture | null = null;
  const armedMessageId = signal<string | null>(null);
  const expandedTools = signal<Record<string, boolean>>({});
  const rows = () => buildRows(store);

  effect(() => {
    const key = store.key();
    expandedTools.set({});
    if (!key) {
      restoredKey = null;
      return;
    }
    const loaded = store.messages()[key];
    if (!loaded) return;
    if (restoredKey === key) return;
    restoredKey = key;
    const conversationId = store.conversationId();
    const reentry = store.reentry();
    requestAnimationFrame(() => {
      const ref = listRef;
      if (!ref) return;
      if (reentry && reentry.key === key && reentry.seenCount < loaded.length) {
        ref.scrollToIndex({ index: reentry.seenCount, viewPosition: 0.08, animated: false });
        return;
      }
      const position = store.readingPosition(conversationId);
      if (position) {
        ref.scrollToIndex({
          index: position.index,
          viewOffset: -position.offset,
          animated: false,
        });
      } else {
        ref.scrollToEnd({ animated: false });
      }
    });
  });

  const rememberPosition = () => {
    const ref = listRef;
    const key = store.key();
    if (!ref || !key) return;
    void ref
      .measureScrollPosition()
      .then((position) => {
        if (position && store.key() === key) store.saveReadingPosition(key, position);
      })
      .catch(() => {
        // The list may have gone or changed; the next scroll end tries again.
      });
  };

  const clearGesture = () => {
    gesture = null;
    armedMessageId.set(null);
  };
  const canBranch = () => store.connection() === "online" && store.conversation() !== null;
  const forkFromMessage = (messageId: string) => {
    store.beginBranch(messageId);
    if (store.draftParentId() && store.conversationId() === null) {
      store.showNotice("已开出子 Agent 草稿 · 基于这条消息");
    }
  };
  const blankBranch = () => {
    store.beginBranch();
    if (store.draftParentId() && store.conversationId() === null) {
      store.showNotice("已开出空白子分支草稿");
    }
  };
  const openMenu = (messageId: string, at?: Point) => {
    openMessageMenu({
      ...(at ? { at } : {}),
      canBranch: canBranch(),
      onForkMessage: () => forkFromMessage(messageId),
      onBlankBranch: blankBranch,
      onPark: props.onOpenPark,
    });
  };
  const beginRightPress = (messageId: string, event: ContextMenuEvent) => {
    if (event.pointerType === null) {
      // Keyboard (Shift+F10 / Menu key) or assistive technology: no drag.
      openMenu(messageId);
      return;
    }
    gesture = {
      startX: event.pagePosition.x,
      startY: event.pagePosition.y,
      messageId,
      armed: false,
    };
    armedMessageId.set(null);
  };
  const onPaneMouseMove = (event: MouseEvent) => {
    const active = gesture;
    if (!active) return;
    if (event.pressedButton !== "right") {
      if (event.pressedButton === null || event.pressedButton === "left") clearGesture();
      return;
    }
    const armed = isForkDrag(
      { x: active.startX, y: active.startY },
      event.pagePosition,
    );
    if (armed !== active.armed) {
      active.armed = armed;
      armedMessageId.set(armed ? active.messageId : null);
    }
  };
  const onPaneMouseUp = (event: MouseEvent) => {
    const active = gesture;
    if (!active) return;
    if (event.button !== "right") {
      if (event.button !== null) clearGesture();
      return;
    }
    const armed = isForkDrag(
      { x: active.startX, y: active.startY },
      event.pagePosition,
    );
    clearGesture();
    if (armed) {
      if (canBranch()) {
        forkFromMessage(active.messageId);
      } else {
        store.showNotice("连接后才能从这条消息分出子 Agent");
      }
      return;
    }
    openMenu(active.messageId, event.pagePosition);
  };
  const toggleTool = (callId: string) => {
    expandedTools.update((all) => ({ ...all, [callId]: !all[callId] }));
  };

  return (
    <View
      class="flex-1 min-w-0 flex-col bg-background"
      onMouseMove={onPaneMouseMove}
      onMouseUp={onPaneMouseUp}
      onMouseLeave={clearGesture}
    >
      <If
        when={rows().length === 0}
        else={
          <List
            testID="transcript"
            each={rows()}
            keyExtractor={(row) => row.key}
            class="flex-1"
            contentClass="px-[16px] pt-[8px] pb-[16px]"
            estimatedItemSize={96}
            initialScrollAtEnd
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 80 }}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            onScrollEnd={rememberPosition}
            ref={(node) => {
              listRef = node;
            }}
            header={
              <View class="w-full self-center" style={{ maxWidth: contentMax }}>
                <ConversationOrigin
                  store={store}
                  onShowEvidence={props.onShowEvidence}
                  onMergeParent={props.onMergeParent}
                />
              </View>
            }
          >
            {(row) => (
              <RowCell
                store={store}
                row={row}
                armedMessageId={armedMessageId}
                expandedTools={expandedTools}
                onToggleTool={toggleTool}
                onMessageContextMenu={beginRightPress}
                onOpenMessageMenu={(messageId) => openMenu(messageId)}
              />
            )}
          </List>
        }
      >
        <View testID="blank-line" class="flex-1 w-full self-center px-5 justify-end" style={{ maxWidth: 680 }}>
          <ConversationOrigin
            store={store}
            onShowEvidence={props.onShowEvidence}
            onMergeParent={props.onMergeParent}
          />
        </View>
      </If>

      <View class="shrink-0 items-center bg-background px-[16px] pt-[4px] pb-[calc(env(keyboard-inset-height)+12px)]">
        <View class="w-full flex-col gap-[8px]" style={{ maxWidth: rows().length ? contentMax : 680 }}>
          <Composer
            store={store}
            onOpenPark={props.onOpenPark}
            focusRequest={props.focusRequest}
          />
        </View>
      </View>

      <If when={!props.compact && rows().length === 0}><View class="flex-1" /></If>
    </View>
  );
}
