import { Image, batch, computed, Clipboard, effect, List, reduceMotion, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import type { Bounds, ContextMenuEvent, ListRef, MouseEvent, Point } from "nsh";
import { Composer } from "./Composer";
import { animateLayout, enterMotion, transitionStyle } from "./motion";
import { isForkDrag, openMessageMenu } from "./ContextMenu";
import { ConversationOrigin } from "./conversation/Origin";
import { RowCell } from "./conversation/RowCell";
import foveaIcon from "./icons/fovea.svg";
import { Glyph, Press } from "./atoms";
import { MorphSource, openMorphPage } from "./Morph";
import { transcriptBranches } from "./conversation/rows";
import type { FoveaStore } from "../store";
import { readingWidth } from "../theme";

export interface ConversationProps {
  store: FoveaStore;
  compact: boolean;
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
}

interface ForkGesture {
  startX: number;
  startY: number;
  messageId: string;
  armed: boolean;
}

interface ReadingAnchor {
  rowKey: string;
  offset: number;
  ratio: number;
}

const followThreshold = 80;

function JumpToLatest(props: { onPress: () => void }) {
  const motion = enterMotion("rise", "fast");
  return (
    <View
      class="absolute bottom-3 right-4"
      style={{ ...motion.style, zIndex: 10 }}
    >
      <Press
        testID="jump-to-latest"
        label={t("a11y.jumpToLatest")}
        onPress={props.onPress}
        size="sm"
        class="h-8 px-3 rounded-(--radius-pill) border border-rule bg-popover"
      >
        <Glyph mark="↓" class="text-ink" />
        <Text class="text-(--size-caption) font-medium text-ink">
          {t("conversation.jumpToLatest")}
        </Text>
      </Press>
    </View>
  );
}

export function Conversation(props: ConversationProps) {
  const store = props.store;
  let listRef: ListRef | null = null;
  let restoredKey: string | null = null;
  let gesture: ForkGesture | null = null;
  const armedMessageId = signal<string | null>(null);
  const expandedTools = signal<Record<string, boolean>>({});
  const hasNewContent = signal(false);
  const followingAtEnd = signal(true);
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
  let readingAnchor: ReadingAnchor | null = null;
  let anchorRequest = 0;
  let reflowSequence = 0;
  let reflowing = false;
  let lastContentHeight = 0;
  let lastOffsetY = 0;
  let lastViewportHeight = 0;
  let lastAtBottom = true;
  const rowHeights = new Map<string, number>();
  let listWidth: number | null = null;
  let windowWidth = windowSize().width;
  let layoutEpoch = 0;
  let followingEnd = true;
  let dragging = false;
  let restoring = false;
  let observedConversation: string | null = null;
  let observedTail = "";

  const setFollowing = (next: boolean) => {
    followingEnd = next;
    followingAtEnd.set(next);
  };

  const messageTail = computed(() => {
    const home = store.workspaceId();
    const conversationId = store.conversationId();
    const messages = home && conversationId ? store.messagesFor(home, conversationId) : [];
    const last = messages[messages.length - 1];
    return `${last?.id ?? ""}:${last?.text.length ?? 0}:${last?.pending ? 1 : 0}`;
  });

  const activeTail = computed(() => {
    const conversationId = store.conversationId();
    const active = conversationId
      ? store
          .runsFor(conversationId)
          .map((run) =>
            [
              run.id,
              run.status,
              run.text.length,
              run.thoughts.length,
              run.tools.length,
              run.tools.map((tool) => `${tool.callId}:${tool.status}`).join(","),
              run.permissions.map((prompt) => prompt.requestId).join(","),
            ].join(":")
          )
          .join("|")
      : "";
    return active;
  });

  effect(() => {
    store.key();
    store.lastFocusedMessageId.set(null);
    layoutEpoch++;
    anchorRequest++;
    reflowSequence++;
    listWidth = null;
    gesture = null;
    armedMessageId.set(null);
    readingAnchor = null;
    rowHeights.clear();
    setFollowing(true);
    dragging = false;
    restoring = false;
    reflowing = false;
    lastContentHeight = 0;
    lastOffsetY = 0;
    lastViewportHeight = 0;
    lastAtBottom = true;
    hasNewContent.set(false);
    expandedTools.set({});
    restoreForks(store.key());
  });

  effect(() => {
    const key = store.key();
    const revision = `${messageTail()}:${activeTail()}`;
    if (key !== observedConversation) {
      observedConversation = key;
      observedTail = revision;
      hasNewContent.set(false);
      return;
    }
    if (observedTail === revision) return;
    if (observedTail.length > 0 && !followingEnd) {
      hasNewContent.set(true);
    }
    observedTail = revision;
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
        setFollowing(false);
        readingAnchor = null;
        hasNewContent.set(false);
        ref.scrollToIndex({ index: divider, viewPosition: 0.08, animated: false });
      } else {
        const position = store.readingPosition(conversationId);
        if (position && rows().length > 0) {
          setFollowing(false);
          readingAnchor = null;
          hasNewContent.set(false);
          const index = rows().findIndex((row) => row.key === position.rowKey);
          ref.scrollToIndex({
            index: index >= 0 ? index : Math.max(0, Math.min(position.index, rows().length - 1)),
            viewOffset: -position.offset,
            animated: false,
          });
        } else {
          setFollowing(true);
          readingAnchor = null;
          hasNewContent.set(false);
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
      setFollowing(false);
      readingAnchor = null;
      hasNewContent.set(false);
      store.lastFocusedMessageId.set(messageId);
      listRef?.scrollToIndex({ index, viewPosition: 0.3, animated: true });
      store.clearFocusedMessage();
    });
  });

  const leaveEnd = () => {
    setFollowing(false);
  };

  const followEnd = () => {
    setFollowing(true);
    readingAnchor = null;
    hasNewContent.set(false);
    reflowSequence++;
    restoring = false;
    reflowing = false;
  };

  const restoreReadingAnchor = () => {
    const ref = listRef;
    const target = readingAnchor;
    if (!ref || !target) return;
    const index = rows().findIndex((row) => row.key === target.rowKey);
    if (index < 0) return;
    const height = rowHeights.get(target.rowKey);
    const offset = target.offset < 0 || !height ? target.offset : target.ratio * height;
    ref.scrollToIndex({ index, viewOffset: -offset, animated: false });
  };

  const recordReadingAnchor = (save: boolean) => {
    const ref = listRef;
    const key = store.key();
    if (!ref || !key) return;
    const epoch = layoutEpoch;
    const request = ++anchorRequest;
    void ref.measureScrollPosition().then((position) => {
      if (
        !position ||
        request !== anchorRequest ||
        epoch !== layoutEpoch ||
        ref !== listRef ||
        store.key() !== key
      ) return;
      const source = rows();
      const rowKey =
        position.index >= 0 && position.index < source.length
          ? source.at(position.index).key
          : undefined;
      if (!rowKey) return;
      const height = rowHeights.get(rowKey);
      const ratio = height && position.offset >= 0
        ? Math.max(0, Math.min(1, position.offset / height))
        : 0;
      readingAnchor = { rowKey, offset: position.offset, ratio };
      if (save) store.saveReadingPosition(key, { ...position, rowKey });
    }, () => {
      // The native list may already have been detached during navigation.
    });
  };

  const onRowLayout = (key: string, height: number) => {
    const previous = rowHeights.get(key);
    rowHeights.set(key, height);
    if (
      reflowing &&
      readingAnchor?.rowKey === key &&
      previous !== undefined &&
      Math.abs(previous - height) >= 0.5
    ) {
      restoreReadingAnchor();
    }
  };

  const onListLayout = (event: { bounds: Bounds }) => {
    const width = event.bounds.size.width;
    lastViewportHeight = event.bounds.size.height;
    const resized = windowWidth !== windowSize().width;
    const changed = listWidth !== null && Math.abs(width - listWidth) >= 0.5;
    windowWidth = windowSize().width;
    listWidth = width;
    if (!changed) return;
    layoutEpoch++;
    reflowSequence++;
    if (!listRef || resized || dragging) {
      restoring = false;
      reflowing = false;
      return;
    }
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
    // Keep the same relative position inside the row so the paragraph being
    // read stays put while the text wraps to its new width.
    const ref = listRef;
    const token = reflowSequence;
    restoring = true;
    reflowing = true;
    restoreReadingAnchor();
    requestAnimationFrame(() => {
      if (token !== reflowSequence || ref !== listRef) return;
      restoreReadingAnchor();
      requestAnimationFrame(() => {
        if (token !== reflowSequence || ref !== listRef) return;
        restoring = false;
        reflowing = false;
        recordReadingAnchor(true);
      });
    });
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
      animateLayout(armed ? "fast" : "instant");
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
    if (callId.startsWith("activity:") || callId.includes(":diff:")) {
      animateLayout("fast");
    }
    expandedTools.update((all) => ({ ...all, [callId]: value ?? !all[callId] }));
  };

  const paneWidth = signal(0);
  const widthHandle = (side: -1 | 1) => {
    let origin = 0;
    let width = 0;
    let lastTap = 0;
    let original = 0;
    return (
      <View testID={side === -1 ? "reading-left" : "reading-right"}
        class="absolute top-0 bottom-0 w-2 items-center justify-center opacity-0 hover:opacity-100"
        style={{
          cursor: "ew-resize",
          [side === -1 ? "left" : "right"]: Math.max(0, (paneWidth() - store.chatWidth()) / 2 - 4),
          ...transitionStyle("opacity", "fast"),
        }}
        onStartShouldSetResponder={() => true}
        onResponderGrant={(event) => {
          origin = event.pageX;
          original = store.chatWidth();
          width = Math.min(original, paneWidth());
        }}
        onResponderMove={(event) => {
          const next = Math.round(width + side * (event.pageX - origin) * 2);
          store.chatWidth.set(Math.max(readingWidth.min, Math.min(next, Math.floor(paneWidth()), readingWidth.max)));
        }}
        onResponderRelease={(event) => {
          const now = Date.now();
          const tap = Math.abs(event.pageX - origin) < 3;
          const reset = tap && lastTap > 0 && now - lastTap < 360;
          lastTap = tap && !reset ? now : 0;
          store.setChatWidth(reset ? readingWidth.initial : tap ? original : store.chatWidth());
        }}
        onResponderTerminate={() => store.chatWidth.set(original)}>
        <View class="h-12 w-0.5 rounded-full bg-muted-foreground" />
      </View>
    );
  };
  const jumpToLatest = () => {
    followEnd();
    listRef?.scrollToEnd({ animated: !reduceMotion() });
  };
  return (
    <View
      class="relative flex-1 min-w-0 flex-col bg-background"
      onLayout={({ bounds }) => paneWidth.set(bounds.size.width)}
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
          <MorphSource id="conversation:return-note" class="flex-1 min-w-0 flex-row items-center">
            <Press row testID="return-note-edit" label={t("a11y.editReturnNote")}
              onPress={() => openMorphPage("conversation:return-note", props.onEditReturnNote)}
              class="flex-1 min-w-0 gap-2 justify-start rounded-(--radius-control)">
              <Glyph mark="◷" />
              <View class="flex-1 min-w-0 flex-col gap-0.5">
                <Text class="text-(--size-caption) font-medium text-subtle">{t("conversation.returnNote")}</Text>
                <Text class="text-(--size-label) text-ink leading-[1.55]">{store.returnNote() ?? ""}</Text>
              </View>
              <Text class="text-(--size-caption) text-muted-foreground">{t("common.edit")}</Text>
            </Press>
          </MorphSource>
          <Press
            testID="return-note-clear"
            label={t("a11y.clearReturnNote")}
            onPress={() => void store.clearReturnNote()}
            class="w-7 h-7 rounded-(--radius-control)"
          >
            <Glyph mark="×" />
          </Press>
        </View>
      </If>

      <If
        when={rows().length === 0}
        else={
          <View
            class="relative flex-1 min-h-0"
            onWheel={(event) => {
              if (event.delta.y < 0) {
                reflowSequence++;
                restoring = false;
                reflowing = false;
                leaveEnd();
              }
            }}
          >
            <List
              testID="transcript"
              onFocusIn={() => props.onAreaFocus("conversation")}
              each={rows()}
              keyExtractor={(row) => row.key}
              class="flex-1"
              fadingEdgeLength={{ end: 12 }}
              contentClass="px-4 pt-4 pb-2"
              estimatedItemSize={96}
              initialScrollAtEnd
              maintainVisibleContentPosition={{
                autoscrollToBottomThreshold: followingAtEnd() ? followThreshold : 0,
                animated: true,
              }}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              scrollEventThrottle={120}
              onLayout={onListLayout}
              onContentSizeChange={(event) => {
                lastContentHeight = event.size.height;
              }}
              onScroll={({ offset, contentSize, size }) => {
                const nextOffset = offset.y;
                const nextContentHeight = contentSize.height;
                const nextViewportHeight = size.height;
                const contentChanged =
                  Math.abs(nextContentHeight - lastContentHeight) > 0.5 ||
                  Math.abs(nextViewportHeight - lastViewportHeight) > 0.5;
                const moved = Math.abs(nextOffset - lastOffsetY) > 0.5;
                const scrolledUp = nextOffset < lastOffsetY - 0.5;
                const distance = nextContentHeight - nextViewportHeight - nextOffset;
                const atEnd = distance <= followThreshold;
                const atBottom = distance <= 1;
                lastContentHeight = nextContentHeight;
                lastViewportHeight = nextViewportHeight;
                lastOffsetY = nextOffset;
                lastAtBottom = atBottom;
                if (!restoring) {
                  if (followingEnd) {
                    if (atEnd) {
                      if (scrolledUp && !contentChanged) leaveEnd();
                    } else if (!contentChanged && (moved || dragging)) {
                      leaveEnd();
                    }
                  } else if (atBottom && !dragging) {
                    followEnd();
                  }
                  if (!followingEnd) recordReadingAnchor(false);
                }
                if (nextOffset <= 160) void store.loadOlderHistory();
              }}
              onScrollDragStart={() => {
                dragging = true;
                restoring = false;
                reflowing = false;
                reflowSequence++;
                leaveEnd();
              }}
              onScrollEnd={(event) => {
                dragging = false;
                lastOffsetY = event.offset.y;
                lastAtBottom =
                  lastContentHeight > 0 &&
                  lastViewportHeight > 0 &&
                  lastContentHeight - lastViewportHeight - event.offset.y <= 1;
                if (restoring) return;
                if (lastAtBottom) followEnd();
                recordReadingAnchor(true);
              }}
              ref={(node) => {
                listRef = node;
              }}
              header={
                <View class="w-full self-center" style={{ maxWidth: store.chatWidth() }}>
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
                  onRowLayout={onRowLayout}
                />
              )}
            </List>
            <If when={hasNewContent()}>
              <JumpToLatest onPress={jumpToLatest} />
            </If>
          </View>
        }
      >
        <View testID="blank-line" class="flex-1 w-full self-center px-4 justify-end" style={{ maxWidth: store.chatWidth() }}>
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
        <View class="w-full flex-col gap-2" style={{ maxWidth: store.chatWidth() }}>
          <Composer
            store={store}
            onOpenPark={props.onOpenPark}
            focusRequest={props.focusRequest}
            onResetSession={props.onResetSession}
            onOpenSettings={props.onOpenWorkspaceSettings}
          />
        </View>
      </View>
      <If when={!props.compact && !rows().length && !store.parentOf()}><View class="flex-1" /></If>
      <If when={!props.compact && paneWidth() > readingWidth.min}>
        {widthHandle(-1)}
        {widthHandle(1)}
      </If>
    </View>
  );
}
