import { Image, batch, Clipboard, effect, List, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import type { Bounds, ContextMenuEvent, ListRef, MouseEvent, Point } from "nsh";
import { Composer } from "./Composer";
import { animateLayout, transitionStyle } from "./motion";
import { isForkDrag, openMessageMenu } from "./ContextMenu";
import { ConversationOrigin } from "./conversation/Origin";
import { RowCell } from "./conversation/RowCell";
import foveaIcon from "./icons/fovea.svg";
import { Glyph, Press } from "./atoms";
import { MorphSource, openMorphPage } from "./Morph";
import { conversationRows } from "./conversation/rows";
import type { FoveaStore } from "../store";
import { chatWidthMax } from "../theme";

export interface ConversationProps {
  store: FoveaStore;
  onOpenBranch: (seed: { messageId?: string } | null) => void;
  compact: boolean;
  /** Opens the Park panel supplied by Shell. */
  onOpenPark: () => void;
  /** Opens the Merge into parent confirmation supplied by Shell. */
  onMergeParent: () => void;
  /** Incremented by Shell when a command asks to focus the composer. */
  focusRequest: () => number;
  /** Opens the dialog for the conversation's "look here first" note. */
  onEditReturnNote: () => void;
  /** Opens the confirmation for starting a fresh Agent session. */
  onResetSession?: () => void;
  /** Opens Workspace & Agents settings from the empty state. */
  onOpenWorkspaceSettings?: () => void;
  /** Opens the full directive detail for an inline attention decision. */
  onOpenInstruction?: (instructionId: string) => void;
}

interface ForkGesture {
  startX: number;
  startY: number;
  messageId: string;
  armed: boolean;
}

const followThreshold = 80;

export function Conversation(props: ConversationProps) {
  const store = props.store;
  let listRef: ListRef | null = null;
  let restoredKey: string | null = null;
  let gesture: ForkGesture | null = null;
  const armedMessageId = signal<string | null>(null);
  const expandedTools = signal<Record<string, boolean>>({});
  const rows = conversationRows(store);
  // Spotlight keeps the current exchange bright and dims older history.
  const spotDim = (row: { key: string }) => {
    if (!store.spotlight()) return false;
    const all = rows();
    let lastUser = -1;
    for (let index = all.length - 1; index >= 0; index--) {
      const item = all.at(index);
      if (item.kind === "message" && item.message.role === "user") {
        lastUser = index;
        break;
      }
    }
    if (lastUser < 0) return false;
    const index = all.findIndex((item) => item.key === row.key);
    return index >= 0 && index < lastUser;
  };
  let readingAnchor: { rowKey: string; offset: number } | null = null;
  let listWidth: number | null = null;
  let windowWidth = windowSize().width;
  let layoutEpoch = 0;
  let followingEnd = true;
  let dragging = false;
  let restoring = false;

  effect(() => {
    store.key();
    store.lastFocusedMessageId.set(null);
    layoutEpoch++;
    listWidth = null;
    gesture = null;
    armedMessageId.set(null);
    readingAnchor = null;
    followingEnd = true;
    dragging = false;
    expandedTools.set({});
  });

  effect(() => {
    const key = store.key();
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
      if (!ref || store.key() !== key) return;
      const divider = reentry?.key === key ? rows().findIndex((row) => row.kind === "divider") : -1;
      if (divider >= 0 && reentry && reentry.seenCount < loaded.length) {
        followingEnd = false;
        ref.scrollToIndex({ index: divider, viewPosition: 0.08, animated: false });
      } else {
        const position = store.readingPosition(conversationId);
        if (position && rows().length > 0) {
          followingEnd = false;
          const index = rows().findIndex((row) => row.key === position.rowKey);
          ref.scrollToIndex({
            index: index >= 0 ? index : Math.max(0, Math.min(position.index, rows().length - 1)),
            viewOffset: -position.offset,
            animated: false,
          });
        } else {
          ref.scrollToEnd({ animated: false });
        }
      }
      // Capture the anchored message once the list has laid this restore out.
      requestAnimationFrame(() => {
        if (store.key() !== key) return;
        recordReadingAnchor(false);
      });
    });
  });

  effect(() => {
    const messageId = store.focusedMessageId();
    if (!messageId) return;
    const key = store.key();
    if (!key || !store.messages()[key]) return;
    requestAnimationFrame(() => {
      if (store.key() !== key || store.focusedMessageId() !== messageId) return;
      const index = rows().findIndex(
        (row) => row.kind === "message" && row.message.id === messageId,
      );
      if (index < 0) return;
      followingEnd = false;
      listRef?.scrollToIndex({ index, viewPosition: 0.3, animated: true });
      store.clearFocusedMessage();
    });
  });

  const recordReadingAnchor = (save: boolean) => {
    const ref = listRef;
    const key = store.key();
    if (!ref || !key) return;
    const epoch = layoutEpoch;
    void ref.measureScrollPosition().then((position) => {
      if (!position || epoch !== layoutEpoch || ref !== listRef || store.key() !== key) return;
      const source = rows();
      const rowKey =
        position.index >= 0 && position.index < source.length
          ? source.at(position.index).key
          : undefined;
      if (!rowKey) return;
      readingAnchor = { rowKey, offset: position.offset };
      if (save) store.saveReadingPosition(key, { ...position, rowKey });
    }, () => {
      // The native list may already have been detached during navigation.
    });
  };

  const onListLayout = (event: { bounds: Bounds }) => {
    const width = event.bounds.size.width;
    const resized = windowWidth !== windowSize().width;
    const changed = listWidth !== null && Math.abs(width - listWidth) >= 0.5;
    windowWidth = windowSize().width;
    listWidth = width;
    if (!changed) return;
    layoutEpoch++;
    if (!listRef || resized || dragging) return;
    if (followingEnd) {
      // A reader at the live edge stays pinned to the last reply even when the
      // composer or transcript height changes during a panel reflow.
      const ref = listRef;
      requestAnimationFrame(() => {
        if (ref === listRef && followingEnd) ref?.scrollToEnd({ animated: false });
      });
      return;
    }
    if (!readingAnchor) return;
    // Only correct a panel reflow. A fork or divider may have shifted the row index.
    const target = readingAnchor;
    const index = rows().findIndex((row) => row.key === target.rowKey);
    if (index < 0) return;
    // Keep the user's pre-reflow offset while our own scroll events and
    // frame-by-frame width changes settle.
    restoring = true;
    listRef.scrollToIndex({ index, viewOffset: -target.offset, animated: false });
    requestAnimationFrame(() => requestAnimationFrame(() => { restoring = false; }));
  };

  const clearGesture = () => {
    if (gesture?.armed) animateLayout("instant");
    gesture = null;
    armedMessageId.set(null);
  };
  const canBranch = () => store.connection() === "online" && store.conversation() !== null;
  const forkFromMessage = (messageId: string) => {
    store.beginBranch(messageId);
    if (store.draftParentId() && store.conversationId() === null) {
      store.showNotice(t("conversation.forkNotice"));
    }
  };
  const blankBranch = () => {
    store.beginBranch();
    if (store.draftParentId() && store.conversationId() === null) {
      store.showNotice(t("conversation.blankForkNotice"));
    }
  };
  const openMenu = (messageId: string, at?: Point) => {
    const text = store.currentMessages().find((message) => message.id === messageId)?.text ?? "";
    openMessageMenu({
      ...(at ? { at } : {}),
      canBranch: canBranch(),
      onCopy: () => {
        void Clipboard.writeText(text).then(
          () => store.showNotice(t("conversation.copied")),
          () => store.showNotice(t("conversation.copyFailed")),
        );
      },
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
      if (!armed) animateLayout("instant");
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
    if (armed && canBranch()) {
      // Release the source badge and mount the draft reference in one commit.
      batch(() => {
        gesture = null;
        armedMessageId.set(null);
        forkFromMessage(active.messageId);
      });
      return;
    }
    clearGesture();
    if (armed) store.showNotice(t("conversation.forkNeedsConnection"));
    else openMenu(active.messageId, event.pagePosition);
  };
  const toggleTool = (callId: string) => {
    expandedTools.update((all) => ({ ...all, [callId]: !all[callId] }));
  };
  const primaryDecision = () => store.attention()?.needsHuman[0] ?? null;
  const showDecision = () => primaryDecision() !== null && windowSize().height >= 480;

  return (
    <View
      class="flex-1 min-w-0 flex-col bg-background"
      onMouseMove={onPaneMouseMove}
      onMouseUp={onPaneMouseUp}
      onMouseLeave={clearGesture}
    >
      <If when={store.returnNote()}>
        <View
          testID="return-note"
          class="shrink-0 flex-row items-start gap-[10px] px-[18px] py-[10px] border-b border-rule-soft bg-surface"
          style={transitionStyle("background-color, border-color", "normal")}
        >
          <Glyph mark="◷" />
          <View class="flex-1 min-w-0 flex-col gap-[2px]">
            <Text class="text-(--size-caption) font-medium text-subtle">{t("conversation.returnNote")}</Text>
            <Text class="text-(--size-label) text-ink leading-[1.55]">
              {store.returnNote() ?? ""}
            </Text>
          </View>
          <MorphSource id="conversation:return-note" class="flex-row items-center">
            <Press
              testID="return-note-edit"
              label={t("a11y.editReturnNote")}
              onPress={() => openMorphPage("conversation:return-note", props.onEditReturnNote)}
              class="h-[26px] px-[7px]"
            >
              <Text class="text-(--size-caption) text-muted-foreground">{t("common.edit")}</Text>
            </Press>
          </MorphSource>
          <Press
            testID="return-note-clear"
            label={t("a11y.clearReturnNote")}
            onPress={() => store.clearReturnNote()}
            class="w-[26px] h-[26px]"
          >
            <Glyph mark="×" />
          </Press>
        </View>
      </If>

      <If when={showDecision()}>
        <View
          testID="conversation-decision"
          class="shrink-0 mx-[20px] mt-[12px] flex-col gap-[6px] rounded-(--radius-panel) border border-warn/30 bg-warn-bg px-[12px] py-[10px]"
        >
          <View class="flex-row items-center gap-[8px]">
            <Glyph mark="◇" class="text-warn" />
            <Text class="flex-1 text-(--size-caption) font-semibold text-warn">
              {t("attention.needsDecision")}
            </Text>
            <Press
              testID="conversation-decision-open"
              label={t("attention.openDecision")}
              onPress={() => {
                const decision = primaryDecision();
                if (decision) props.onOpenInstruction?.(decision.id);
              }}
              class="h-[26px] px-[8px] rounded-(--radius-control) border border-rule-soft bg-card"
            >
              <Text class="text-(--size-caption) text-ink">{t("attention.openDecision")}</Text>
            </Press>
          </View>
          <Text class="text-(--size-label) font-medium text-ink" style={{ numberOfLines: 2 }}>
            {primaryDecision()?.title ?? ""}
          </Text>
          <If when={primaryDecision()?.detail}>
            <Text class="text-(--size-caption) text-muted-foreground leading-[1.5]" style={{ numberOfLines: 2 }}>
              {primaryDecision()?.detail ?? ""}
            </Text>
          </If>
        </View>
      </If>

      <If
        when={rows().length === 0}
        else={
          <List
            testID="transcript"
            each={rows()}
            keyExtractor={(row) => row.key}
            class="flex-1"
            contentClass="px-[20px] pt-[16px] pb-[24px]"
            estimatedItemSize={96}
            initialScrollAtEnd
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: followThreshold }}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={120}
            onLayout={onListLayout}
            onScroll={({ offset, contentSize, size }) => {
              followingEnd = contentSize.height - size.height - offset.y <= followThreshold;
              if (!followingEnd && !restoring) recordReadingAnchor(false);
              if (offset.y <= 160) void store.loadOlderHistory();
            }}
            onScrollDragStart={() => { dragging = true; restoring = false; }}
            onScrollEnd={() => {
              dragging = false;
              if (!restoring) recordReadingAnchor(true);
            }}
            ref={(node) => {
              listRef = node;
            }}
            header={
              <View class="w-full self-center" style={{ maxWidth: chatWidthMax(store.chatWidth()) }}>
                <ConversationOrigin
                  store={store}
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
                spotDim={spotDim}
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
          <If
            when={store.parentOf()}
            else={
              <View class="flex-1 items-center justify-end pb-[24px]">
                <View
                  testID="conversation-empty"
                  class="w-full flex-col items-center gap-[12px]"
                >
                  <Image src={foveaIcon} accessible={false} class="w-[42px] h-[42px] tint-current text-ink" />
                  <Text
                    role="header"
                    accessibilityLevel={2}
                    class="text-(--size-heading) font-semibold tracking-[-0.02em] text-ink"
                  >
                    {t("conversation.emptyTitle")}
                  </Text>
                  <If when={!store.agent() && props.onOpenWorkspaceSettings}>
                    <Press
                      testID="empty-configure-workspace"
                      label={t("conversation.configure")}
                      onPress={props.onOpenWorkspaceSettings}
                      class="mt-[4px] h-[30px] px-[12px] rounded-(--radius-control) bg-ink"
                    >
                      <Text class="text-(--size-caption) text-background font-medium">
                        {t("conversation.configure")}
                      </Text>
                    </Press>
                  </If>
                </View>
              </View>
            }
          >
            <ConversationOrigin
              store={store}
              onMergeParent={props.onMergeParent}
            />
          </If>
        </View>
      </If>

      <View class="shrink-0 items-center bg-background px-[16px] pt-[4px] pb-[calc(env(keyboard-inset-height)+12px)]">
        <View class="w-full flex-col gap-[8px]" style={{ maxWidth: rows().length ? chatWidthMax(store.chatWidth()) : 680 }}>
          <Composer
            store={store}
            onOpenPark={props.onOpenPark}
            focusRequest={props.focusRequest}
            onResetSession={props.onResetSession}
          />
        </View>
      </View>

      <If when={!props.compact && rows().length === 0}><View class="flex-1" /></If>
    </View>
  );
}
