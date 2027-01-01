import { appInfo, signal, windowSize, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Input, Tabs, TabsList, TabsTrigger } from "nsh-ui";
import { FileDialog } from "nsh/desktop";
import { Glyph, Press } from "./atoms";
import { Appearance } from "./Appearance";
import { ActionRow, InfoRow, SelectField, ToggleRow } from "./controls";
import { ShortcutList } from "./KeyboardShortcuts";
import { WorkbenchSettings } from "./WorkbenchSettings";
import { createKeyedMotion, transitionStyle, sharedBoundsProps } from "./motion";
import { PageHeader, SectionGroup } from "./system";
import type { FoveaStore } from "../store";

const sections = [
  { id: "appearance", mark: "◧", group: "preferences" },
  { id: "conversation", mark: "message", group: null },
  { id: "notifications", mark: "bell", group: null },
  { id: "shortcuts", mark: "⌨", group: null },
  { id: "workspace", mark: "⑃", group: "workspace" },
  { id: "connection", mark: "⌂", group: "system" },
  { id: "storage", mark: "◷", group: null },
  { id: "about", mark: "◇", group: null },
] as const;

export type SettingsSection = (typeof sections)[number]["id"];

function NavGroup(props: { label: string }) {
  return (
    <Text class="px-2 pt-3 pb-1 text-(--size-caption) font-medium text-subtle">
      {props.label}
    </Text>
  );
}

function ConversationSettings(props: { store: FoveaStore }) {
  return (
    <SectionGroup>
      <ToggleRow
        testID="setting-machine-activity"
        label={t("settings.conversation.machineActivity")}
        checked={props.store.showMachineActivity()}
        onChange={(next) => props.store.setShowMachineActivity(next)}
      />
      <ToggleRow
        testID="setting-composer-context"
        label={t("settings.conversation.composerContext")}
        checked={props.store.showComposerContext()}
        onChange={(next) => props.store.setShowComposerContext(next)}
      />
    </SectionGroup>
  );
}

function NotificationSettings(props: { store: FoveaStore }) {
  const toggle = async () => {
    if (props.store.notificationsEnabled()) {
      props.store.setNotificationsEnabled(false);
      return;
    }
    await props.store.enableNotifications();
  };
  return (
    <SectionGroup>
      <ToggleRow
        testID="setting-notifications-enabled"
        label={t("settings.notifications.enabled")}
        checked={props.store.notificationsEnabled()}
        onChange={() => void toggle()}
      />
      <ActionRow
        testID="setting-test-notification"
        label={t("settings.notifications.test")}
        action={t("settings.notifications.send")}
        disabled={!props.store.notificationsEnabled()}
        onPress={() => void props.store.sendTestNotification()}
      />
    </SectionGroup>
  );
}

function ConnectionSettings(props: {
  store: FoveaStore;
  onOpenConnect: () => void;
  onOpenHome: () => void;
}) {
  const store = props.store;
  const status = () =>
    store.connection() === "online"
      ? t("settings.state.connected")
      : store.connection() === "connecting"
        ? t("settings.state.connecting")
        : t("settings.state.offline");
  return (
    <View class="flex-col gap-6">
      <SectionGroup title={t("settings.connection.runtime")}>
        <InfoRow label={t("settings.connection.status")} value={status()} />
        <InfoRow
          label={t("settings.connection.localDaemon")}
          value={
            store.localDaemon().state === "online"
              ? t("settings.state.running")
              : store.localDaemon().state === "starting"
                ? t("settings.state.starting")
                : store.localDaemon().state === "failed"
                  ? t("settings.state.failed")
                  : t("settings.state.disabled")
          }
        />
        <If when={store.localDaemon().detail}>
          <View class="border-b border-rule-soft px-4 py-3">
            <Text class="text-(--size-caption) leading-relaxed text-danger">
              {store.localDaemon().detail ?? ""}
            </Text>
          </View>
        </If>
        <InfoRow label={t("settings.connection.home")} value={store.home()?.name ?? t("settings.state.none")} />
        <InfoRow label={t("settings.connection.endpoint")} value={store.endpoint() || t("settings.state.notConnected")} mono />
        <InfoRow label={t("settings.connection.agents")} value={String(store.agents().length)} />
        <InfoRow label={t("settings.connection.projects")} value={String(store.projects().length)} />
        <InfoRow label={t("settings.connection.conversations")} value={String(store.conversations().length)} />
      </SectionGroup>
      <If when={store.homes().length > 0}>
        <SectionGroup title={t("settings.connection.homesGroup")}>
          <Each of={store.homes()} key={(home) => home.id}>
            {(home) => (
              <Press
                row
                testID={`settings-home-${home().id}`}
                label={`${t("a11y.switchHome")} · ${home().name}`}
                disabled={home().id === store.homeId()}
                onPress={() => void store.selectHome(home().id)}
                class={`min-h-12 shrink-0 justify-start gap-2 rounded-none border-b border-rule-soft px-4 last:border-b-0 ${
                  home().id === store.homeId() ? "bg-selection" : ""
                }`}
              >
                <Glyph mark="⌂" class={home().id === store.homeId() ? "text-primary" : "text-subtle"} />
                <Text class="flex-1 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                  {home().name}
                </Text>
                <If when={home().id === store.homeId()}>
                  <Text class="text-(--size-caption) font-medium text-primary">{t("settings.connection.current")}</Text>
                </If>
              </Press>
            )}
          </Each>
        </SectionGroup>
      </If>
      <SectionGroup>
        <ActionRow
          testID="settings-open-connect"
          morphKey="settings:connect"
          label={t("settings.connection.manage")}
          action={t("settings.connection.open")}
          onPress={props.onOpenConnect}
        />
        <ActionRow
          testID="settings-open-home"
          morphKey="settings:home"
          label={t("settings.connection.homeRow")}
          action={t("settings.connection.switch")}
          onPress={props.onOpenHome}
          disabled={store.connection() !== "online"}
        />
      </SectionGroup>
    </View>
  );
}

function StorageSettings(props: { store: FoveaStore }) {
  const store = props.store;
  const exportPath = signal<string | null>(null);
  const backupBusy = signal(false);
  const drafts = () => Object.values(store.drafts()).filter((value) => value.trim().length > 0).length;
  const exportBundle = async () => {
    if (backupBusy()) return;
    backupBusy.set(true);
    const summary = await store.exportHomeBundle();
    backupBusy.set(false);
    if (summary) {
      exportPath.set(summary.path);
      store.showNotice(t("settings.storage.exported"));
    }
  };
  const exportBundleAs = async () => {
    if (backupBusy()) return;
    try {
      const path = await FileDialog.saveFile({
        title: t("settings.storage.exportHome"),
        fileName: "fovea-home.fovea.json",
        filters: [{ name: "Fovea bundle", extensions: ["json"] }],
      });
      if (!path) return;
      backupBusy.set(true);
      const summary = await store.exportHomeBundle(path);
      backupBusy.set(false);
      if (summary) {
        exportPath.set(summary.path);
        store.showNotice(t("settings.storage.exported"));
      }
    } catch (error) {
      backupBusy.set(false);
      store.showNotice(t("settings.storage.exportFailed", { message: String(error) }));
    }
  };
  const importBundle = async () => {
    if (backupBusy()) return;
    try {
      const path = await FileDialog.openFile({
        title: t("settings.storage.importHome"),
        filters: [{ name: "Fovea bundle", extensions: ["json"] }],
      });
      if (!path) return;
      backupBusy.set(true);
      await store.importHomeBundle(path);
      backupBusy.set(false);
    } catch (error) {
      backupBusy.set(false);
      store.showNotice(t("settings.storage.importFailed", { message: String(error) }));
    }
  };
  return (
    <View class="flex-col gap-6">
      <SectionGroup title={t("settings.storage.summary")}>
        <InfoRow label={t("settings.storage.drafts")} value={String(drafts())} />
        <InfoRow label={t("settings.storage.parked")} value={String(store.stash().length)} />
        <InfoRow label={t("settings.storage.reading")} value={t("settings.storage.unit.conversations", { count: store.readingPositionCount() })} />
        <InfoRow label={t("settings.storage.returnNotes")} value={t("settings.storage.unit.conversations", { count: Object.keys(store.returnNotes()).length })} />
        <InfoRow label={t("settings.storage.snoozed")} value={String(store.snoozed().length)} />
      </SectionGroup>
      <SectionGroup title={t("settings.storage.backup")}>
        <ActionRow
          testID="settings-export-home"
          label={t("settings.storage.exportHome")}
          action={backupBusy() ? "…" : t("settings.storage.export")}
          disabled={backupBusy() || store.connection() !== "online"}
          onPress={() => void exportBundle()}
        />
        <ActionRow
          testID="settings-export-home-as"
          label={t("settings.storage.exportHome")}
          action={t("settings.storage.exportAs")}
          disabled={backupBusy() || store.connection() !== "online"}
          onPress={() => void exportBundleAs()}
        />
        <ActionRow
          testID="settings-import-home"
          label={t("settings.storage.importHome")}
          action={backupBusy() ? "…" : t("settings.storage.import")}
          disabled={backupBusy() || store.connection() !== "online"}
          onPress={() => void importBundle()}
        />
        <If when={exportPath()}>
          <InfoRow label={t("settings.storage.exported")} value={exportPath() ?? ""} mono />
        </If>
      </SectionGroup>
      <SectionGroup title={t("settings.storage.cleanup")}>
        <ActionRow
          testID="settings-clear-reading"
          label={t("settings.storage.reading")}
          action={t("settings.storage.clear")}
          tone="danger"
          onPress={() => {
            store.clearReadingPositions();
            store.showNotice(t("settings.storage.clearReadingDone"));
          }}
          disabled={store.readingPositionCount() === 0}
        />
        <ActionRow
          testID="settings-clear-return-notes"
          label={t("settings.storage.returnNotes")}
          action={t("settings.storage.clear")}
          tone="danger"
          onPress={() => {
            store.clearReturnNotes();
            store.showNotice(t("settings.storage.clearReturnNotesDone"));
          }}
          disabled={Object.keys(store.returnNotes()).length === 0}
        />
      </SectionGroup>
    </View>
  );
}

function AboutSettings() {
  const info = appInfo();
  return (
    <SectionGroup>
      <InfoRow label={t("settings.about.app")} value={info.name ?? ""} />
      <InfoRow label={t("settings.about.version")} value={`${info.version ?? ""} · build ${info.build ?? ""}`} mono />
      <InfoRow label={t("settings.about.runtime")} value="Native Shell · TSX" />
      <InfoRow label={t("settings.about.executor")} value="fovead · Agent Client Protocol" />
      <InfoRow label={t("settings.about.boundary")} value={t("settings.about.boundaryValue")} />
    </SectionGroup>
  );
}

function SettingsSectionBody(props: {
  store: FoveaStore;
  section: () => SettingsSection;
  onOpenConnect: () => void;
  onOpenHome: () => void;
}) {
  const section = props.section;
  const motion = createKeyedMotion(section, { intent: "rise", speed: "normal" });
  return (
    <View class="w-full flex-col" style={motion.style}>
      <If when={section() === "appearance"}>
        <Appearance store={props.store} />
      </If>
      <If when={section() === "conversation"}>
        <ConversationSettings store={props.store} />
      </If>
      <If when={section() === "notifications"}>
        <NotificationSettings store={props.store} />
      </If>
      <If when={section() === "shortcuts"}>
        <SectionGroup>
          <ShortcutList />
        </SectionGroup>
      </If>
      <If when={section() === "workspace"}>
        <WorkbenchSettings store={props.store} />
      </If>
      <If when={section() === "connection"}>
        <ConnectionSettings
          store={props.store}
          onOpenConnect={props.onOpenConnect}
          onOpenHome={props.onOpenHome}
        />
      </If>
      <If when={section() === "storage"}>
        <StorageSettings store={props.store} />
      </If>
      <If when={section() === "about"}>
        <AboutSettings />
      </If>
    </View>
  );
}

/** Full-window settings surface, mounted in the same native layer as the app shell. */
export function SettingsPage(props: {
  store: FoveaStore;
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  onOpenConnect: () => void;
  onOpenHome: () => void;
}) {
  const store = props.store;
  const section = () => props.section;
  const narrow = () => windowSize().width < 720;
  const heading = (id: SettingsSection) => t(`settings.nav.${id}` as const);
  const query = signal("");
  const matches = () => {
    const words = query().trim().toLowerCase().split(/\s+/);
    const keywords = {
      appearance: "theme dark light language 主题 深色 浅色 语言",
      conversation: [t("settings.conversation.machineActivity"), t("settings.conversation.composerContext")].join(" "),
      notifications: "alerts 通知",
      shortcuts: "keyboard 键盘",
      workspace: "projects agent acp codex claude opencode mcp skills 模型 项目",
      connection: "daemon home 连接",
      storage: [t("settings.storage.drafts"), t("settings.storage.exportHome"), t("settings.storage.importHome")].join(" "),
      about: "version 版本",
    };
    return sections.filter(({ id }) => words.every((word) => (heading(id) + " " + id + " " + keywords[id]).toLowerCase().includes(word)));
  };
  return (
    <View
      testID="settings-page"
      {...sharedBoundsProps("settings-page")}
      class="flex-1 flex-row bg-background"
      style={transitionStyle("background-color", "normal")}
    >
      <If when={!narrow()}>
        <Scroll class="shrink-0 bg-sidebar border-r border-rule-soft" style={{ width: store.sidebarWidth() }}
          contentClass="flex-col gap-2 px-3 pt-3 pb-4">
          <Input testID="settings-search" size="sm" class="w-full"
            accessibilityLabel={t("settings.search")} placeholder={t("settings.search")}
            value={query()} onChange={({ value }) => query.set(value)}
            onSubmit={() => { const first = matches()[0]; if (first) props.onSection(first.id); }} />
          <If when={matches().length === 0}>
            <Text class="px-2 py-3 text-(--size-label) text-subtle">{t("settings.noMatches")}</Text>
          </If>
          <Tabs
            value={section()}
            onChange={({ value }) => props.onSection(value as SettingsSection)}
            orientation="vertical"
          >
            <TabsList
              variant="default"
              size="md"
              accessibilityLabel={t("settings.title")}
              class="w-full bg-transparent p-0 gap-0.5"
            >
              <Each of={matches()} key={(item) => item.id}>
                {(item) => (
                  <View class="gap-0.5">
                    <If when={!query().trim() && item().group}>
                      <NavGroup label={t(`settings.group.${item().group!}` as const)} />
                    </If>
                    <TabsTrigger
                      value={item().id}
                      testID={item().id === "workspace" ? "open-workbench" : `settings-tab-${item().id}`}
                      class={`w-full h-9 px-2 justify-start rounded-(--radius-control) ${
                        section() === item().id ? "bg-sidebar-accent" : ""
                      }`}
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <Glyph mark={item().mark} class={section() === item().id ? "text-ink" : "text-subtle"} />
                        <Text
                          class={`flex-1 text-(--size-label) ${
                            section() === item().id ? "font-medium text-ink" : "text-muted-foreground"
                          }`}
                        >
                          {heading(item().id)}
                        </Text>
                        <If when={item().id === "workspace"}>
                          <Text class="text-(--size-caption) font-mono text-subtle">
                            {String(store.projects().length + store.agents().length)}
                          </Text>
                        </If>
                      </View>
                    </TabsTrigger>
                  </View>
                )}
              </Each>
            </TabsList>
          </Tabs>
        </Scroll>
      </If>
      <Scroll class="flex-1 min-w-0" contentClass="items-center bg-background">
        <View class={`w-full max-w-[760px] flex-col pb-14 ${narrow() ? "px-4 py-5 gap-5" : "px-10 pt-9 gap-6"}`}>
          <If when={narrow()} else={
            <PageHeader
              mark={sections.find((item) => item.id === section())!.mark}
              title={heading(section())}
            />
          }>
            <SelectField
              testID="settings-section"
              label={t("settings.title")}
              value={section()}
              items={sections.map(({ id }) => ({ value: id, title: heading(id) }))}
              onChange={(value) => {
                const next = sections.find((item) => item.id === value);
                if (next) props.onSection(next.id);
              }}
            />
          </If>
          <SettingsSectionBody
            store={store}
            section={section}
            onOpenConnect={props.onOpenConnect}
            onOpenHome={props.onOpenHome}
          />
        </View>
      </Scroll>
    </View>
  );
}
