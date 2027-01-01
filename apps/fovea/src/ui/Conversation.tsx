import { Image, batch, computed, Clipboard, effect, List, signal, Text, View, windowSize } from "nsh";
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
import { transcriptBranches } from "./conversation/rows";
import type { FoveaStore } from "../store";
import { chatWidthMax } from "../theme";

export interface ConversationProps {
  store: FoveaStore;
  onOpenBranch: (seed: { messageId?: string } | null) => void;
  compact: boolean;
  sidebarVisible: boolean;
  /** Opens the Park panel supplied by Shell. */
  onOpenPark: () => void;
  /** Opens the Merge into parent confirmation supplied by Shell. */
  onMergeParent: () => void;
  /** Incremented by Shell when a command asks to focus the composer. */
  focusRequest: () => number;
  onAreaFocus: (area: "composer" | "conversation") => void;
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
  const { rows, toggleBranch, toggleForks, restoreForks } = transcriptBranches(store, expandedTools);
  // Share one reverse walk across visible cells, even on a long streaming thread.
  const currentExchange = computed(() => {
    if (!store.spotlight()) return null;
    const source = rows();
    const keys = new Set<string>();
    for (let i = source.length - 1; i >= 0; i--) {
      const item = source.at(i);
      keys.add(item.key);
      if (item.kind === "message" && item.message.role === "user") return keys;
    }
    return null;
  });
  const spotDim = (row: { key: string }) => {
    const keys = currentExchange();
    return keys !== null && !keys.has(row.key) && row.key !== store.lastFocusedMessageId();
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
    restoreForks(store.key());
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
  const toggleTool = (callId: string, value?: boolean) => {
    if (callId.startsWith("activity:")) animateLayout("fast");
    expandedTools.update((all) => ({ ...all, [callId]: value ?? !all[callId] }));
  };
  const primaryDecision = () => store.attention()?.needsHuman[0] ?? null;
  const showDecision = () => !props.sidebarVisible && primaryDecision() !== null && windowSize().height >= 480;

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
          class="shrink-0 flex-row items-start gap-3 border-b border-rule-soft bg-surface px-5 py-3"
          style={transitionStyle("background-color, border-color", "normal")}
        >
          <Glyph mark="◷" />
          <View class="flex-1 min-w-0 flex-col gap-0.5">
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
              class="h-7 px-2 rounded-(--radius-control)"
            >
              <Text class="text-(--size-caption) text-muted-foreground">{t("common.edit")}</Text>
            </Press>
          </MorphSource>
          <Press
            testID="return-note-clear"
            label={t("a11y.clearReturnNote")}
            onPress={() => store.clearReturnNote()}
            class="w-7 h-7 rounded-(--radius-control)"
          >
            <Glyph mark="×" />
          </Press>
        </View>
      </If>

      <If when={showDecision()}>
        <View testID="conversation-decision" class="shrink-0 px-4 pt-3 items-center">
          <Press
            row
            testID="conversation-decision-open"
            label={`${t("attention.openDecision")} · ${primaryDecision()?.title ?? ""}`}
            onPress={() => {
              const decision = primaryDecision();
              if (decision) props.onOpenInstruction?.(decision.id);
            }}
            class="w-full min-h-10 gap-2 rounded-(--radius-panel) border border-rule-soft bg-warn-bg px-3 py-2.5"
            style={{ maxWidth: chatWidthMax(store.chatWidth()) }}
          >
            <Glyph mark="◇" class="text-warn" />
            <Text class="flex-1 min-w-0 text-(--size-label) font-medium text-ink" style={{ numberOfLines: 2 }}>
              {primaryDecision()?.title ?? ""}
            </Text>
            <Text class="text-(--size-caption) text-warn">{t("attention.openDecision")}</Text>
            <Glyph mark="›" class="text-warn" />
          </Press>
        </View>
      </If>

      <If
        when={rows().length === 0}
        else={
          <List
            testID="transcript"
            onFocusIn={() => props.onAreaFocus("conversation")}
            each={rows()}
            keyExtractor={(row) => row.key}
            class="flex-1"
            fadingEdgeLength={{ end: 12 }}
            contentClass="px-4 pt-5 pb-6"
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
                onToggleForks={toggleForks}
                onToggleBranch={toggleBranch}
              expandedTools={expandedTools}
                onToggleTool={toggleTool}
                onMessageContextMenu={beginRightPress}
                onOpenMessageMenu={(messageId) => openMenu(messageId)}
              />
            )}
          </List>
        }
      >
        <View testID="blank-line" class="flex-1 w-full self-center px-4 justify-end" style={{ maxWidth: 720 }}>
          <If
            when={store.parentOf()}
            else={
              <View class="flex-1 items-center justify-end pb-4">
                <View
                  testID="conversation-empty"
                  class="w-full flex-col items-center gap-4"
                >
                  <View class="w-14 h-14 items-center justify-center rounded-full border border-rule-soft bg-surface">
                    <Image src={foveaIcon} accessible={false} class="w-8 h-8 tint-current text-primary" />
                  </View>
                  <Text
                    role="header"
                    accessibilityLevel={2}
                    class="text-center text-(--size-heading) font-semibold leading-[1.25] text-ink"
                  >
                    {t("conversation.emptyTitle")}
                  </Text>
                  <If when={!store.agent() && props.onOpenWorkspaceSettings}>
                    <Press variant="primary"
                      testID="empty-configure-workspace"
                      label={t("conversation.configure")}
                      onPress={props.onOpenWorkspaceSettings}
                    >
                      <Text class="text-(--size-label) font-medium">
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

      <View onFocusIn={() => props.onAreaFocus("composer")} class="shrink-0 items-center bg-background px-4 pt-2 pb-[calc(env(keyboard-inset-height)+14px)]">
        <View class="w-full flex-col gap-2" style={{ maxWidth: rows().length ? chatWidthMax(store.chatWidth()) : 720 }}>
          <Composer
            store={store}
            onOpenPark={props.onOpenPark}
            focusRequest={props.focusRequest}
            onResetSession={props.onResetSession}
          />
        </View>
      </View>
      <If when={!props.compact && !rows().length && !store.parentOf()}><View class="flex-1" /></If>
    </View>
  );
}
