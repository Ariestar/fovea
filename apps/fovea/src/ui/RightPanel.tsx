import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Tab, Tabs } from "nsh/base";
import { currentWindow } from "nsh/desktop";
import { Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { FilesTab } from "./workspace/FilesTab";
import { GitTab } from "./workspace/GitTab";
import { TerminalTab } from "./TerminalPanel";
import type { FoveaStore } from "../store";

export interface RightPanelProps {
  store: FoveaStore;
  onClose: () => void;
  /** False while the desktop panel is visually closed; pauses polling and tab side effects. */
  open?: boolean;
}

export function RightPanel(props: RightPanelProps) {
  const store = props.store;
  const tab = () => store.rightTab();
  const setTab = (next: "files" | "git" | "terminal") => store.rightTab.set(next);
  effect(() => {
    store.key();
  });
  const visible = () => props.open !== false;
  effect(() => {
    if (!visible() || store.connection() !== "online") return;
    void store.pollWorkspaceChanges();
    const timer = setInterval(() => void store.pollWorkspaceChanges(), 4000);
    const stopFocus = currentWindow()?.on("focusChange", ({ focused }) => {
      if (!focused) return;
      void store.pollWorkspaceChanges();
      void store.refreshAttention();
    });
    return () => {
      clearInterval(timer);
      stopFocus?.();
    };
  });

  const tabClass = "flex-1 h-[30px] px-[8px] items-center justify-center rounded-(--radius-control)";

  return (
    <View
      class="flex-1 min-h-0 flex-col bg-background border-l border-rule-soft"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <View class="h-[54px] flex-row items-center gap-[7px] px-[16px]">
        <Glyph mark="◫" class="text-ink" />
        <Text class="text-(--size-subtitle) font-semibold tracking-[-0.01em] text-ink">Workspace</Text>
        <Text
          class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
          style={{ numberOfLines: 1 }}
        >
          {store.agent()?.workspace?.name ?? ""}
        </Text>
        <If when={store.gitStatus()?.isGit}>
          <Text
            testID="right-branch"
            class="shrink-0 max-w-[34%] text-(--size-caption) font-mono text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {store.gitStatus()?.branch ?? "HEAD"}
          </Text>
        </If>
        <Press onPress={props.onClose} label={t("common.close")} class="w-[28px] h-[28px] rounded-full">
          <Glyph mark="×" />
        </Press>
      </View>

      <View class="px-[14px] pb-[10px]">
        <Tabs
          class="flex-row gap-[2px] w-full p-[2px] rounded-(--radius-inner) bg-surface"
          orientation="horizontal"
          indicatorClass="inset-y-0 rounded-(--radius-control) bg-card border border-rule-soft"
          accessibilityLabel={t("a11y.rightTabs")}
        >
          <Tab
            testID="right-tab-files"
            selected={tab() === "files"}
            onPress={() => setTab("files")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">{t("workspace.tabFiles")}</Text>
          </Tab>
          <Tab
            testID="right-tab-git"
            selected={tab() === "git"}
            onPress={() => setTab("git")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">{t("workspace.tabGit")}</Text>
          </Tab>
          <Tab
            testID="right-tab-terminal"
            selected={tab() === "terminal"}
            onPress={() => setTab("terminal")}
            class={tabClass}
          >
            <Text class="text-(--size-label) text-ink">{t("workspace.tabTerminal")}</Text>
          </Tab>
        </Tabs>
      </View>

      <If when={tab() === "files"}>
        <FilesTab store={store} active={visible} />
      </If>

      <If when={tab() === "git"}>
        <GitTab store={store} />
      </If>

      <If when={tab() === "terminal"}>
        <TerminalTab store={store} />
      </If>
    </View>
  );
}
