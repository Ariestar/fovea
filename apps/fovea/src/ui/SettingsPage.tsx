import { appInfo, createMotion, effect, keymap, reduceMotion, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { JSX } from "nsh";
import { Switch } from "nsh/base";
import { Glyph, Press } from "./atoms";
import { Appearance } from "./Appearance";
import { WorkbenchSettings } from "./WorkbenchSettings";
import { branchTransition, motionSpec, transitionStyle } from "./motion";
import type { FoveaStore } from "../store";

export type SettingsSection =
  | "appearance"
  | "conversation"
  | "notifications"
  | "shortcuts"
  | "workspace"
  | "connection"
  | "storage"
  | "about";

function NavItem(props: {
  testID: string;
  label: string;
  mark: string;
  badge?: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Press
      testID={props.testID}
      label={props.label}
      onPress={props.onPress}
      selected={props.selected}
      class={`h-[36px] px-[10px] gap-[9px] justify-start rounded-(--radius-control) ${
        props.selected ? "bg-sidebar-accent" : "hover:bg-hover/50"
      }`}
      style={transitionStyle("background-color", "fast")}
    >
      <Glyph mark={props.mark} class={props.selected ? "text-ink" : "text-subtle"} />
      <Text
        class={`flex-1 text-(--size-label) ${
          props.selected ? "font-medium text-ink" : "text-muted-foreground"
        }`}
      >
        {props.label}
      </Text>
      <If when={props.badge}>
        <Text class="text-(--size-caption) text-subtle">{props.badge ?? ""}</Text>
      </If>
    </Press>
  );
}

function NavGroup(props: { label: string }) {
  return (
    <Text class="px-[10px] pt-[10px] pb-[4px] text-(--size-caption) font-medium text-subtle">
      {props.label}
    </Text>
  );
}

function SettingsCard(props: { children?: JSX.Element }) {
  return (
    <View
      class="flex-col overflow-hidden rounded-(--radius-panel) border border-rule-soft bg-card px-[18px]"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      {props.children}
    </View>
  );
}

function ToggleRow(props: {
  testID: string;
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <View class="min-h-[52px] flex-row items-center justify-between gap-[24px] py-[12px] border-b border-rule-soft last:border-b-0">
      <Text class="flex-1 min-w-0 text-(--size-body) text-ink">{props.label}</Text>
      <Switch
        testID={props.testID}
        accessibilityLabel={props.label}
        checked={props.checked}
        onChange={(event) => props.onChange(event.checked)}
        trackClass={`w-[42px] h-[24px] shrink-0 rounded-full p-[3px] transition-colors ${
          props.checked ? "bg-ink" : "bg-surface-2"
        }`}
        thumbClass="w-[18px] h-[18px] rounded-full bg-background transition-transform"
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
  onPress: () => void;
}) {
  return (
    <View class="min-h-[52px] flex-row items-center justify-between gap-[24px] py-[12px] border-b border-rule-soft last:border-b-0">
      <Text class="flex-1 min-w-0 text-(--size-body) text-ink">{props.label}</Text>
      <Press
        testID={props.testID}
        label={props.label}
        onPress={props.onPress}
        disabled={props.disabled}
        class="h-[32px] px-[12px] shrink-0 rounded-(--radius-control) border border-rule-soft"
      >
        <Text
          class={`text-(--size-label) ${props.tone === "danger" ? "text-danger" : "text-ink"} ${props.disabled ? "opacity-50" : ""}`}
        >
          {props.action}
        </Text>
      </Press>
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

function ShortcutsSettings() {
  const rows = [
    { id: "command-palette", keys: [keymap.label("mod+k")], label: t("settings.shortcuts.palette") },
    { id: "branch", keys: ["P"], label: t("settings.shortcuts.park") },
    { id: "contemplate", keys: ["T"], label: t("settings.shortcuts.contemplate") },
    { id: "spotlight", keys: ["F"], label: t("settings.shortcuts.spotlight") },
    { id: "shortcuts", keys: ["?", keymap.label("ctrl+/")], label: t("settings.shortcuts.shortcuts") },
    { id: "message-menu", keys: ["Shift+F10"], label: t("settings.shortcuts.messageMenu") },
    { id: "workspace-find", keys: [keymap.label("mod+f")], label: t("settings.shortcuts.workspaceFind") },
    { id: "workspace-save", keys: [keymap.label("mod+s")], label: t("settings.shortcuts.workspaceSave") },
    { id: "agent-tui", keys: [keymap.label("mod+k")], label: t("settings.shortcuts.agentTui") },
    { id: "close", keys: ["Esc"], label: t("settings.shortcuts.close") },
  ];
  return (
    <View class="flex-col">
      <Each of={rows} key={(row) => row.id}>
        {(row) => (
          <View
            testID={`shortcut-${row().id}`}
            class="min-h-[48px] flex-row items-center gap-[12px] border-b border-rule-soft py-[10px]"
          >
            <View class="w-[150px] shrink-0 flex-row items-center gap-[4px]">
              <Each of={row().keys} key="index">
                {(key) => (
                  <View class="h-[22px] min-w-[22px] px-[6px] rounded-(--radius-control) bg-surface items-center justify-center">
                    <Text class="text-(--size-caption) font-mono text-muted-foreground">
                      {key()}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
            <Text class="flex-1 text-(--size-label) text-ink">{row().label}</Text>
          </View>
        )}
      </Each>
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
                label={`切换到 Home ${home().name}`}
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
        label={t("settings.connection.manage")}
        action={t("settings.connection.open")}
        onPress={props.onOpenConnect}
      />
      <ActionRow
        testID="settings-open-home"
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
  const drafts = () => Object.values(store.drafts()).filter((value) => value.trim().length > 0).length;
  return (
    <View class="flex-col">
      <InfoRow label={t("settings.storage.drafts")} value={String(drafts())} />
      <InfoRow label={t("settings.storage.parked")} value={String(store.stash().length)} />
      <InfoRow label={t("settings.storage.reading")} value={t("settings.storage.unit.conversations", { count: store.readingPositionCount() })} />
      <InfoRow label={t("settings.storage.returnNotes")} value={t("settings.storage.unit.conversations", { count: Object.keys(store.returnNotes()).length })} />
      <InfoRow label={t("settings.storage.snoozed")} value={String(store.snoozed().length)} />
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
  const motion = createMotion({ initial: { opacity: 1, translateY: 0 } });
  const section = props.section;
  let shown = section();
  effect(() => {
    const next = section();
    if (next === shown) return;
    shown = next;
    void motion.play(motionSpec("rise", "normal", true));
  });
  return (
    <View class="flex-col" style={motion.style}>
      <If when={section() === "appearance"}>
        <SettingsCard>
          <Appearance store={props.store} />
        </SettingsCard>
      </If>
      <If when={section() === "conversation"}>
        <SettingsCard>
          <ConversationSettings store={props.store} />
        </SettingsCard>
      </If>
      <If when={section() === "notifications"}>
        <SettingsCard>
          <NotificationSettings store={props.store} />
        </SettingsCard>
      </If>
      <If when={section() === "shortcuts"}>
        <SettingsCard>
          <ShortcutsSettings />
        </SettingsCard>
      </If>
      <If when={section() === "workspace"}>
        <WorkbenchSettings store={props.store} />
      </If>
      <If when={section() === "connection"}>
        <SettingsCard>
          <ConnectionSettings
            store={props.store}
            onOpenConnect={props.onOpenConnect}
            onOpenHome={props.onOpenHome}
          />
        </SettingsCard>
      </If>
      <If when={section() === "storage"}>
        <SettingsCard>
          <StorageSettings store={props.store} />
        </SettingsCard>
      </If>
      <If when={section() === "about"}>
        <SettingsCard>
          <AboutSettings />
        </SettingsCard>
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
  onClose: () => void;
}) {
  const store = props.store;
  const section = () => props.section;
  const group = () =>
    ({
      appearance: "settings.group.preferences",
      conversation: "settings.group.preferences",
      notifications: "settings.group.preferences",
      shortcuts: "settings.group.preferences",
      workspace: "settings.group.workspace",
      connection: "settings.group.system",
      storage: "settings.group.system",
      about: "settings.group.system",
    } as const)[section()];
  const heading = () =>
    t(`settings.nav.${section()}` as "settings.nav.appearance");
  return (
    <View
      testID="settings-page"
      sharedBounds={reduceMotion() ? undefined : "settings-page"}
      sharedResize="clip"
      sharedTransition={branchTransition.enter}
      class="flex-1 flex-row bg-background"
      style={transitionStyle("background-color", "normal")}
    >
      <View class="w-[236px] shrink-0 flex-col bg-sidebar border-r border-rule-soft px-[14px] pt-[16px] pb-[16px]">
        <View class="flex-row items-center gap-[8px] px-[8px] pb-[14px]">
          <Text class="flex-1 text-(--size-title) font-semibold tracking-[-0.02em] text-ink">
            {t("settings.title")}
          </Text>
          <Press
            testID="settings-close"
            onPress={props.onClose}
            label={t("settings.nav.back")}
            class="w-[30px] h-[30px] rounded-full"
          >
            <Glyph mark="×" />
          </Press>
        </View>

        <NavGroup label={t("settings.group.preferences")} />
        <View class="flex-col gap-[1px]">
          <NavItem
            testID="settings-tab-appearance"
            label={t("settings.nav.appearance")}
            mark="◧"
            selected={section() === "appearance"}
            onPress={() => props.onSection("appearance")}
          />
          <NavItem
            testID="settings-tab-conversation"
            label={t("settings.nav.conversation")}
            mark="◫"
            selected={section() === "conversation"}
            onPress={() => props.onSection("conversation")}
          />
          <NavItem
            testID="settings-tab-notifications"
            label={t("settings.nav.notifications")}
            mark="✧"
            selected={section() === "notifications"}
            onPress={() => props.onSection("notifications")}
          />
          <NavItem
            testID="settings-tab-shortcuts"
            label={t("settings.nav.shortcuts")}
            mark="⌨"
            selected={section() === "shortcuts"}
            onPress={() => props.onSection("shortcuts")}
          />
        </View>

        <NavGroup label={t("settings.group.workspace")} />
        <NavItem
          testID="open-workbench"
          label={t("settings.nav.workspace")}
          mark="⑃"
          badge={`${store.projects().length + store.agents().length}`}
          selected={section() === "workspace"}
          onPress={() => props.onSection("workspace")}
        />

        <NavGroup label={t("settings.group.system")} />
        <View class="flex-col gap-[1px]">
          <NavItem
            testID="settings-tab-connection"
            label={t("settings.nav.connection")}
            mark="⌂"
            selected={section() === "connection"}
            onPress={() => props.onSection("connection")}
          />
          <NavItem
            testID="settings-tab-storage"
            label={t("settings.nav.storage")}
            mark="◷"
            selected={section() === "storage"}
            onPress={() => props.onSection("storage")}
          />
          <NavItem
            testID="settings-tab-about"
            label={t("settings.nav.about")}
            mark="◇"
            selected={section() === "about"}
            onPress={() => props.onSection("about")}
          />
        </View>

        <View class="flex-1" />
        <View class="border-t border-rule-soft pt-[12px] px-[8px] flex-col gap-[3px]">
          <Text class="text-(--size-caption) font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
            {store.home()?.name ?? t("settings.home.disconnected")}
          </Text>
        </View>
      </View>

      <Scroll class="flex-1 min-w-0">
        <View class="w-full max-w-[860px] flex-col gap-[24px] px-[44px] pt-[36px] pb-[52px]">
          <View class="flex-col gap-[7px]">
            <Text class="text-(--size-micro) font-mono uppercase tracking-[0.12em] text-subtle">
              {t("settings.title")} / {t(group())}
            </Text>
            <Text
              role="header"
              accessibilityLevel={1}
              class="text-(--size-display) font-semibold tracking-[-0.035em] text-ink"
            >
              {heading()}
            </Text>
          </View>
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
