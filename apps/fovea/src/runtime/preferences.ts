import { currentWindow, isAvailable as hasDesktop } from "nsh/desktop";
import { Notifications, signal } from "nsh";
import { t } from "nsh/i18n";
import { chatWidths, selectedStyles, type ChatWidth, type Scheme } from "../theme";
import type { ThemeMode, UiPrefs } from "../persistence";
import { stashItem } from "../persistence";
import { frameId } from "../client";
import type { ReadingPosition, StashItem } from "../model";
import { NotificationPolicy } from "../store/notification-policy";
import { messageOf } from "../store/parse";

/** Durable appearance, drafts, local stash and notification preferences. */
export class PreferencesRuntime {
  readonly styles = signal(selectedStyles());
  readonly theme = signal<ThemeMode>("system");
  readonly chatWidth = signal<ChatWidth>("comfortable");
  readonly showMachineActivity = signal(true);
  readonly showComposerContext = signal(true);
  readonly notificationsEnabled = signal(false);
  readonly readingPositionCount = signal(0);
  readonly sidebarWidth = signal(236);
  readonly rightWidth = signal(340);
  readonly workspaceTreeHeight = signal(240);
  readonly gitDiffLayout = signal<"unified" | "split">("unified");
  readonly gitIgnoreWhitespace = signal(false);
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
    this.showMachineActivity.set(prefs.showMachineActivity);
    this.showComposerContext.set(prefs.showComposerContext);
    this.notificationsEnabled.set(prefs.notificationsEnabled);
    this.readingPositionCount.set(Object.keys(prefs.readingPositions).length);
    this.sidebarWidth.set(prefs.sidebarWidth);
    this.rightWidth.set(prefs.rightWidth);
    this.workspaceTreeHeight.set(prefs.workspaceTreeHeight ?? 240);
    this.gitDiffLayout.set(prefs.gitDiffLayout ?? "unified");
    this.gitIgnoreWhitespace.set(prefs.gitIgnoreWhitespace === true);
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
    if (!(width in chatWidths)) return;
    this.chatWidth.set(width);
    this.prefs.chatWidth = width;
    this.touch();
  }
  setShowMachineActivity(value: boolean): void {
    this.showMachineActivity.set(value);
    this.prefs.showMachineActivity = value;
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
