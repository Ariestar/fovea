import { currentWindow, isAvailable as hasDesktop } from "nsh/desktop";
import { Notifications, signal } from "nsh";
import { t } from "nsh/i18n";
import { readingWidth, validReadingWidth, selectedStyles, type ChatWidth, type Scheme } from "../theme";
import type { ThemeMode, UiPrefs } from "../persistence";
import { stashItem } from "../persistence";
import { frameId } from "../client";
import type { ReadingPosition, StashItem } from "../model";
import {
  recordAttentionAction as appendAttentionAction,
} from "../attention/history";
import type {
  AttentionHistoryAction,
  AttentionHistoryData,
} from "../attention/types";
import { NotificationPolicy } from "../store/notification-policy";
import { messageOf } from "../store/parse";
import { collapseDock, defaultDockLayouts, defaultDockTree, type DockLayoutDocument, type DockNode } from "./dock";

/** Durable appearance, drafts, local stash and notification preferences. */
export class PreferencesRuntime {
  readonly styles = signal(selectedStyles());
  readonly theme = signal<ThemeMode>("system");
  readonly chatWidth = signal<ChatWidth>(readingWidth.initial);
  readonly attentionDeferred = signal<Record<string, number>>({});
  readonly attentionRead = signal<string[]>([]);
  readonly attentionHistory = signal<AttentionHistoryData>({ version: 1, buckets: {} });
  readonly attentionBudgetSeconds = signal(120);
  readonly pinnedPanes = signal<string[]>([]);
  readonly showComposerContext = signal(true);
  readonly notificationsEnabled = signal(false);
  readonly readingPositionCount = signal(0);
  readonly sidebarWidth = signal(236);
  readonly rightWidth = signal(340);
  readonly workspaceTreeHeight = signal(240);
  readonly gitDiffLayout = signal<"unified" | "split">("unified");
  readonly gitIgnoreWhitespace = signal(false);
  readonly layouts = signal<DockLayoutDocument[]>(defaultDockLayouts());
  readonly activeLayoutId = signal("default");
  readonly dockLayout = signal<DockNode>(defaultDockTree());
  readonly drafts = signal<Record<string, string>>({});
  readonly stash = signal<StashItem[]>([]);
  private readonly notificationPolicy = new NotificationPolicy();

  constructor(
    private readonly prefs: UiPrefs,
    private readonly touch: () => void,
    private readonly showNotice: (message: string) => void,
    private readonly draftKey: () => string | null,
    private readonly draft: () => string,
    private readonly key: () => string | null,
  ) {
    this.theme.set(prefs.theme);
    this.styles.set(prefs.styles);
    this.chatWidth.set(prefs.chatWidth);
    this.attentionDeferred.set({ ...prefs.attentionDeferred });
    this.attentionRead.set(prefs.attentionRead.slice());
    this.attentionHistory.set(prefs.attentionHistory);
    this.attentionBudgetSeconds.set(prefs.attentionBudgetSeconds);
    this.pinnedPanes.set(prefs.pinnedPanes);
    this.showComposerContext.set(prefs.showComposerContext);
    this.notificationsEnabled.set(prefs.notificationsEnabled);
    this.readingPositionCount.set(Object.keys(prefs.readingPositions).length);
    this.sidebarWidth.set(prefs.sidebarWidth);
    this.rightWidth.set(prefs.rightWidth);
    this.workspaceTreeHeight.set(prefs.workspaceTreeHeight);
    this.gitDiffLayout.set(prefs.gitDiffLayout);
    const layouts = prefs.workspaceLayouts;
    const active = layouts.find((layout) => layout.id === prefs.activeWorkspaceLayoutId);
    if (!active) throw new Error(`Unknown active workspace layout: ${prefs.activeWorkspaceLayoutId}`);
    this.layouts.set(layouts);
    this.activeLayoutId.set(active.id);
    this.dockLayout.set(active.tree);
    this.gitIgnoreWhitespace.set(prefs.gitIgnoreWhitespace);
    this.drafts.set({ ...prefs.drafts });
    this.stash.set(prefs.stash.slice());
  }

  setDraft(key: string, text: string): void {
    this.drafts.update((all) => ({ ...all, [key]: text }));
    if (text) this.prefs.drafts[key] = text;
    else delete this.prefs.drafts[key];
    this.touch();
  }
  saveReadingPosition(key: string, position: ReadingPosition): void {
    this.prefs.readingPositions[key] = position;
    this.readingPositionCount.set(Object.keys(this.prefs.readingPositions).length);
    this.touch();
  }
  clearReadingPositions(): void {
    this.prefs.readingPositions = {};
    this.readingPositionCount.set(0);
    this.touch();
  }
  setChatWidth(width: ChatWidth): void {
    if (!validReadingWidth(width)) return;
    this.chatWidth.set(width);
    this.prefs.chatWidth = width;
    this.touch();
  }
  setPaneFollow(leaf: string, follow: boolean): void {
    const key = `${this.activeLayoutId()}:${leaf}`;
    const pinned = new Set(this.pinnedPanes());
    if (follow) pinned.delete(key);
    else pinned.add(key);
    this.prefs.pinnedPanes = [...pinned];
    this.pinnedPanes.set(this.prefs.pinnedPanes);
    this.touch();
  }
  deferAttention(id: string, until: number): void {
    const next = Object.fromEntries(Object.entries(this.prefs.attentionDeferred).filter(([, deadline]) => deadline > Date.now()));
    if (until > Date.now()) next[id] = until;
    else delete next[id];
    this.attentionDeferred.set(next);
    this.prefs.attentionDeferred = { ...next };
    this.touch();
  }
  markResultsRead(ids: string[]): void {
    const next = [...new Set([...this.prefs.attentionRead, ...ids])];
    if (next.length === this.prefs.attentionRead.length) return;
    this.attentionRead.set(next);
    this.prefs.attentionRead = next.slice();
    this.touch();
  }
  clearAttentionRead(): void {
    this.attentionRead.set([]);
    this.prefs.attentionRead = [];
    this.touch();
  }
  recordAttentionAction(bucketKey: string, action: AttentionHistoryAction, elapsedSeconds?: number): void {
    const next = appendAttentionAction(this.attentionHistory(), bucketKey, action, elapsedSeconds);
    this.attentionHistory.set(next);
    this.prefs.attentionHistory = next;
    this.touch();
  }
  setAttentionBudgetSeconds(seconds: number): void {
    if (!Number.isInteger(seconds) || seconds < 30 || seconds > 600) return;
    this.attentionBudgetSeconds.set(seconds);
    this.prefs.attentionBudgetSeconds = seconds;
    this.touch();
  }
  setShowComposerContext(value: boolean): void {
    this.showComposerContext.set(value);
    this.prefs.showComposerContext = value;
    this.touch();
  }
  setNotificationsEnabled(value: boolean): void {
    this.notificationsEnabled.set(value);
    this.prefs.notificationsEnabled = value;
    this.touch();
  }
  async enableNotifications(): Promise<boolean> {
    try {
      const permission = await Notifications.requestPermission();
      if (permission === "granted") {
        this.setNotificationsEnabled(true);
        return true;
      }
      this.showNotice(
        permission === "denied"
          ? t("store.notifyDenied")
          : t("store.notifyUnsupported"),
      );
      return false;
    } catch (error) {
      this.showNotice(t("store.notifyPermissionFailed", { message: messageOf(error) }));
      return false;
    }
  }
  async sendTestNotification(): Promise<boolean> {
    if (!this.notificationsEnabled()) {
      this.showNotice(t("store.notifyEnableFirst"));
      return false;
    }
    try {
      let permission = await Notifications.permission();
      if (permission !== "granted") {
        permission = await Notifications.requestPermission();
      }
      if (permission !== "granted") {
        this.showNotice(
          permission === "denied"
            ? t("store.notifyDenied")
            : t("store.notifyUnsupported"),
        );
        return false;
      }
      const shown = await Notifications.show({
        id: `fovea:test:${Date.now()}`,
        title: t("store.notifyTestTitle"),
        body: t("store.notifyTestBody"),
      });
      this.showNotice(shown ? t("store.notifyTestSent") : t("store.notifyTestFailed"));
      return shown;
    } catch (error) {
      this.showNotice(t("store.notifyTestError", { message: messageOf(error) }));
      return false;
    }
  }
  notify(title: string, body: string, id: string): void {
    if (!this.notificationsEnabled()) return;
    if (hasDesktop) {
      const state = currentWindow().state();
      if (!state || state.focused) return;
    }
    if (!this.notificationPolicy.allow(id, Date.now())) return;
    void Notifications.permission()
      .then((permission) => {
        if (permission !== "granted") return false;
        return Notifications.show({ id: `fovea:${id}`, title, body });
      })
      .catch(() => {
        // Notification permission or display can fail; the in-app attention queue remains the source of truth.
        return false;
      });
  }
  setGitDiffLayout(layout: "unified" | "split"): void {
    this.gitDiffLayout.set(layout);
    this.prefs.gitDiffLayout = layout;
    this.touch();
  }
  setGitIgnoreWhitespace(enabled: boolean): void {
    this.gitIgnoreWhitespace.set(enabled);
    this.prefs.gitIgnoreWhitespace = enabled;
    this.touch();
  }
  private commitLayouts(layouts: DockLayoutDocument[], activeId: string): void {
    this.layouts.set(layouts);
    this.activeLayoutId.set(activeId);
    this.prefs.workspaceLayouts = layouts;
    this.prefs.activeWorkspaceLayoutId = activeId;
    const active = layouts.find((layout) => layout.id === activeId);
    if (!active) throw new Error(`Unknown active workspace layout: ${activeId}`);
    this.dockLayout.set(active.tree);
    this.touch();
  }

  setDockLayout(next: DockNode): void {
    const id = this.activeLayoutId();
    const layouts = this.layouts().map((layout) => layout.id === id ? { ...layout, tree: next } : layout);
    this.commitLayouts(layouts, id);
  }

  switchLayout(id: string): boolean {
    if (!this.layouts().some((layout) => layout.id === id)) return false;
    this.commitLayouts(this.layouts(), id);
    return true;
  }

  saveLayout(name: string): DockLayoutDocument | null {
    const clean = name.trim().slice(0, 40);
    if (!clean) return null;
    const id = `layout-${Date.now().toString(36)}-${Math.floor(Math.random() * 1_000_000).toString(36)}`;
    const document: DockLayoutDocument = { id, name: clean, tree: this.dockLayout() };
    this.commitLayouts([...this.layouts(), document], id);
    return document;
  }

  deleteLayout(id: string): boolean {
    const layouts = this.layouts();
    if (layouts.length <= 1 || !layouts.some((layout) => layout.id === id)) return false;
    const remaining = layouts.filter((layout) => layout.id !== id);
    const active = this.activeLayoutId() === id ? remaining[0].id : this.activeLayoutId();
    this.commitLayouts(remaining, active);
    return true;
  }

  resetLayout(): void {
    this.setDockLayout(collapseDock(this.dockLayout()));
  }


  setWorkspaceTreeHeight(height: number): void {
    const next = Math.round(Math.max(120, Math.min(460, height)));
    if (next === this.workspaceTreeHeight()) return;
    this.workspaceTreeHeight.set(next);
    this.prefs.workspaceTreeHeight = next;
    this.touch();
  }
  setStyle(scheme: Scheme, value: string): void {
    const selection = selectedStyles({ ...this.styles(), [scheme]: value });
    this.styles.set(selection);
    this.prefs.styles = selection;
    this.touch();
  }
  setTheme(mode: ThemeMode): void {
    this.theme.set(mode);
    this.prefs.theme = mode;
    this.touch();
  }
  addStash(text: string, source: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.stash.update((items) => [stashItem(frameId("stash"), clean, source), ...items]);
    this.prefs.stash = this.stash();
    this.touch();
    this.showNotice(t("store.parkedLocally"));
  }
  parkDraft(source = t("composer.messageInput")): boolean {
    const text = this.draft();
    const key = this.draftKey();
    if (!key || !text.trim()) return false;
    this.addStash(text, source);
    this.setDraft(key, "");
    return true;
  }
  removeStash(id: string): void {
    this.stash.update((items) => items.filter((item) => item.id !== id));
    this.prefs.stash = this.stash();
    this.touch();
  }
  useStash(id: string): void {
    const item = this.stash().find((entry) => entry.id === id);
    if (!item) return;
    const key = this.key();
    if (key) this.setDraft(key, this.drafts()[key] ? `${this.drafts()[key]}\n${item.text}` : item.text);
    this.removeStash(id);
  }

}
