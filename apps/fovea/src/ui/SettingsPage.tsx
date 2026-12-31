import { appInfo, reduceMotion, signal, windowSize, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Input, Switch, Tabs, TabsList, TabsTrigger } from "nsh-ui";
import { FileDialog } from "nsh/desktop";
import { Glyph, Press } from "./atoms";
import { Appearance } from "./Appearance";
import { SettingChoice } from "./controls";
import { ShortcutList } from "./KeyboardShortcuts";
import { WorkbenchSettings } from "./WorkbenchSettings";
import { MorphSource, openMorphPage } from "./Morph";
import { createKeyedMotion, transitionStyle, sharedBoundsProps } from "./motion";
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
    <Text class="px-[10px] pt-[10px] pb-[4px] text-(--size-caption) font-medium text-subtle">
      {props.label}
    </Text>
  );
}

function ToggleRow(props: {
  testID: string;
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <View class="min-h-[52px] flex-row items-center justify-between gap-[12px] py-[12px] border-b border-rule-soft last:border-b-0">
      <Text class="flex-1 min-w-0 text-(--size-body) text-ink">{props.label}</Text>
      <Switch
        testID={props.testID}
        accessibilityLabel={props.label}
        checked={props.checked}
        size="sm"
        onChange={(event) => props.onChange(event.checked)}
      />
    </View>
  );
}

function InfoRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <View class="min-h-[48px] flex-row items-center justify-between gap-[24px] py-[11px] border-b border-rule-soft last:border-b-0">
      <Text class="text-(--size-body) text-muted-foreground">{props.label}</Text>
      <Text
        class={`min-w-0 text-right text-(--size-label) text-ink ${props.mono ? "font-mono text-(--size-caption)" : ""}`}
        style={{ numberOfLines: 2 }}
      >
        {props.value}
      </Text>
    </View>
  );
}

function ActionRow(props: {
  testID: string;
  label: string;
  action: string;
  disabled?: boolean;
  tone?: "plain" | "danger";
  morphKey?: string;
  onPress: () => void;
}) {
  const button = (onPress: () => void) => (
    <Press
      testID={props.testID}
      label={props.label}
      onPress={onPress}
      disabled={props.disabled}
      class="h-[32px] px-[12px] shrink-0 rounded-(--radius-control) border border-rule-soft"
    >
      <Text
        class={`text-(--size-label) ${props.tone === "danger" ? "text-danger" : "text-ink"} ${props.disabled ? "opacity-50" : ""}`}
      >
        {props.action}
      </Text>
    </Press>
  );
  return (
    <View class="min-h-[52px] flex-row items-center justify-between gap-[12px] py-[12px] border-b border-rule-soft last:border-b-0">
      <Text class="flex-1 min-w-0 text-(--size-body) text-ink">{props.label}</Text>
      {props.morphKey
        ? (
          <MorphSource id={props.morphKey} class="shrink-0 flex-row items-center">
            {button(() => openMorphPage(props.morphKey!, props.onPress))}
          </MorphSource>
        )
        : button(props.onPress)}
    </View>
  );
}

function ConversationSettings(props: { store: FoveaStore }) {
  return (
    <View class="flex-col">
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
    </View>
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
    <View class="flex-col">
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
    </View>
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
    <View class="flex-col">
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
        <Text class="py-[8px] text-(--size-caption) text-danger leading-[1.55]">
          {store.localDaemon().detail ?? ""}
        </Text>
      </If>
      <InfoRow label={t("settings.connection.home")} value={store.home()?.name ?? t("settings.state.none")} />
      <InfoRow label={t("settings.connection.endpoint")} value={store.endpoint() || t("settings.state.notConnected")} mono />
      <InfoRow label={t("settings.connection.agents")} value={String(store.agents().length)} />
      <InfoRow label={t("settings.connection.projects")} value={String(store.projects().length)} />
      <InfoRow label={t("settings.connection.conversations")} value={String(store.conversations().length)} />
      <If when={store.homes().length > 0}>
        <View class="flex-col pt-[6px] pb-[8px] border-b border-rule-soft gap-[4px]">
          <Text class="py-[6px] text-(--size-caption) font-medium text-subtle">{t("settings.connection.homes")}</Text>
          <Each of={store.homes()} key={(home) => home.id}>
            {(home) => (
              <Press
                testID={`settings-home-${home().id}`}
                label={`${t("a11y.switchHome")} · ${home().name}`}
                disabled={home().id === store.homeId()}
                onPress={() => void store.selectHome(home().id)}
                class={`h-[36px] px-[10px] justify-start gap-[8px] rounded-(--radius-control) ${
                  home().id === store.homeId() ? "bg-sidebar-accent" : "hover:bg-hover/50"
                }`}
              >
                <Text class="flex-1 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                  {home().name}
                </Text>
                <If when={home().id === store.homeId()}>
                  <Text class="text-(--size-caption) text-subtle">{t("settings.connection.current")}</Text>
                </If>
              </Press>
            )}
          </Each>
        </View>
      </If>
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
    <View class="flex-col">
      <InfoRow label={t("settings.storage.drafts")} value={String(drafts())} />
      <InfoRow label={t("settings.storage.parked")} value={String(store.stash().length)} />
      <InfoRow label={t("settings.storage.reading")} value={t("settings.storage.unit.conversations", { count: store.readingPositionCount() })} />
      <InfoRow label={t("settings.storage.returnNotes")} value={t("settings.storage.unit.conversations", { count: Object.keys(store.returnNotes()).length })} />
      <InfoRow label={t("settings.storage.snoozed")} value={String(store.snoozed().length)} />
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
      <ActionRow
        testID="settings-clear-reading"
        label={t("settings.storage.reading")}
        action={t("settings.storage.clear")}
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
        onPress={() => {
          store.clearReturnNotes();
          store.showNotice(t("settings.storage.clearReturnNotesDone"));
        }}
        disabled={Object.keys(store.returnNotes()).length === 0}
      />
    </View>
  );
}

function AboutSettings() {
  const info = appInfo();
  return (
    <View class="flex-col">
      <InfoRow label={t("settings.about.app")} value={info.name ?? "Fovea"} />
      <InfoRow label={t("settings.about.version")} value={`${info.version ?? "0.1.0"} · build ${info.build ?? 1}`} mono />
      <InfoRow label={t("settings.about.runtime")} value="Native Shell · TSX" />
      <InfoRow label={t("settings.about.executor")} value="fovead · Agent Client Protocol" />
      <InfoRow label={t("settings.about.boundary")} value={t("settings.about.boundaryValue")} />
    </View>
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
    <View class="flex-col rounded-(--radius-panel) border border-rule-soft bg-card px-[16px] py-[4px]" style={motion.style}>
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
        <ShortcutList />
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
          contentClass="px-[10px] pt-[10px] pb-[16px]">
          <Input testID="settings-search" size="sm" class="w-full mb-[8px]"
            accessibilityLabel={t("settings.search")} placeholder={t("settings.search")}
            value={query()} onChange={({ value }) => query.set(value)}
            onSubmit={() => { const first = matches()[0]; if (first) props.onSection(first.id); }} />
          <If when={matches().length === 0}>
            <Text class="p-[12px] text-(--size-label) text-subtle">{t("settings.noMatches")}</Text>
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
              class="w-full bg-transparent p-0 gap-[2px]"
            >
              <Each of={matches()} key={(item) => item.id}>
                {(item) => (
                  <View class="gap-[2px]">
                    <If when={!query().trim() && item().group}>
                      <NavGroup label={t(`settings.group.${item().group!}` as const)} />
                    </If>
                    <TabsTrigger
                      value={item().id}
                      testID={item().id === "workspace" ? "open-workbench" : `settings-tab-${item().id}`}
                      class="w-full h-[36px] px-[10px] justify-start rounded-(--radius-control)"
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-[9px]">
                        <Glyph mark={item().mark} class={section() === item().id ? "text-ink" : "text-subtle"} />
                        <Text
                          class={`flex-1 text-(--size-label) ${
                            section() === item().id ? "font-medium text-ink" : "text-muted-foreground"
                          }`}
                        >
                          {heading(item().id)}
                        </Text>
                        <If when={item().id === "workspace"}>
                          <Text class="text-(--size-caption) text-subtle">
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
      <Scroll class="flex-1 min-w-0" contentClass="items-center">
        <View class={`w-full max-w-[820px] flex-col pb-[48px] ${narrow() ? "px-[16px] gap-[8px]" : "px-[36px] pt-[36px] gap-[20px]"}`}>
          <If when={narrow()} else={
            <Text role="header" accessibilityLevel={1} class="text-(--size-heading) font-semibold tracking-[-0.02em] text-ink pb-[16px] border-b border-rule-soft">
              {heading(section())}
            </Text>
          }>
            <SettingChoice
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
