import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { currentWindow } from "nsh/desktop";
import { Input, Popover } from "nsh-ui";
import { Glyph, hint, IconButton, Press } from "./atoms";
import { transitionStyle } from "./motion";
import { DockWorkspace } from "./workspace/DockWorkspace";
import { dockTreeHasSplit, leaves } from "../runtime/dock";
import type { FoveaStore } from "../store";

export interface RightPanelProps {
  store: FoveaStore;
  onClose: () => void;
  /** False while the desktop panel is visually closed; pauses polling and tab side effects. */
  open?: boolean;
  onOpenInstruction?: (id: string) => void;
  wide?: boolean;
  onToggleWide?: () => void;
}

export function RightPanel(props: RightPanelProps) {
  const store = props.store;
  const tab = () => store.rightTab();
  const layoutOpen = signal(false);
  const layoutName = signal("");
  const visible = () => props.open !== false;
  const split = () => dockTreeHasSplit(store.dockLayout());
  const usesWorkspace = () =>
    leaves(store.dockLayout()).some((leaf) => leaf.active === "overview" || leaf.active === "files" || leaf.active === "git");
  effect(() => {
    if (!visible() || store.connection() !== "online" || !usesWorkspace() || store.maximizedDock()) return;
    const scope = store.terminalScopeKey();
    if (!scope) return;
    let disposed = false;
    void Promise.resolve().then(() => {
      if (disposed) return;
      void store.workbench.refreshWorkspace();
      void store.workbench.pollWorkspaceChanges();
    });
    const timer = setInterval(() => void store.workbench.pollWorkspaceChanges(), 4000);
    const stopFocus = currentWindow()?.on("focusChange", ({ focused }) => {
      if (!focused) return;
      void store.workbench.pollWorkspaceChanges();
      void store.refreshAttention();
    });
    return () => {
      disposed = true;
      clearInterval(timer);
      stopFocus?.();
    };
  });

  return (
    <View
      class="flex-1 min-h-0 flex-col bg-canvas"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <View class="h-11 shrink-0 flex-row items-center gap-1 border-b border-rule-soft px-3">
        <Text class="text-(--size-body) font-semibold text-ink">{t("workspace.title")}</Text>
        <View class="flex-1 min-w-0 flex-row items-center gap-1.5 justify-end">
          <If when={!split() && tab() !== "git" && store.workbench.gitStatus()?.isGit && store.workbench.gitStatus()?.branch}>
            <Press testID="right-open-git" label={t("workspace.tabGit")} tooltip={hint(t("workspace.tabGit"))}
              class="min-w-0 shrink h-7 px-2 gap-1.5 rounded-(--radius-control) bg-surface" onPress={() => store.rightTab.set("git")}>
              <Glyph mark="⑂" />
              <Text testID="right-branch" class="shrink min-w-0 text-(--size-caption) font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                {store.workbench.gitStatus()?.branch ?? ""}
              </Text>
            </Press>
          </If>
        </View>
        <Popover
          open={layoutOpen()}
          onOpenChange={(event) => layoutOpen.set(event.open)}
          placement="bottom"
          align="end"
          class="w-[260px] p-3"
          trigger={
            <Press testID="right-layout-menu" label={t("dock.layout")} expanded={layoutOpen()}
              onPress={() => layoutOpen.set(!layoutOpen())} class="h-7 px-2 gap-1.5 rounded-(--radius-control)">
              <Glyph mark="◫" />
              <Text class="text-(--size-caption) text-muted-foreground">{t("dock.layout")}</Text>
            </Press>
          }
        >
          <View class="flex-col gap-1">
            <Text class="px-2 py-1 text-(--size-caption) font-semibold text-subtle">{t("dock.layouts")}</Text>
            <Each of={store.dockLayouts()} key={(layout) => layout.id}>
              {(layout) => (
                <View class="flex-row items-center gap-1">
                  <Press row testID={`dock-layout-${layout().id}`} selected={store.activeDockLayoutId() === layout().id}
                    label={layout().id === "default" ? t("dock.defaultLayout") : layout().name}
                    onPress={() => {
                      if (store.switchDockLayout(layout().id)) {
                        const next = store.dockLayout();
                        const active = leaves(next).flatMap((leaf) => leaf.active).find((panel) => panel !== null);
                        if (active) store.rightTab.set(active);
                      }
                      layoutOpen.set(false);
                    }}
                    class={`flex-1 min-w-0 min-h-8 px-2 gap-2 justify-start rounded-(--radius-control) ${
                      store.activeDockLayoutId() === layout().id ? "bg-selection" : ""
                    }`}>
                    <Glyph mark={store.activeDockLayoutId() === layout().id ? "check" : "file"} class={store.activeDockLayoutId() === layout().id ? "text-primary" : ""} />
                    <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>
                      {layout().id === "default" ? t("dock.defaultLayout") : layout().name}
                    </Text>
                  </Press>
                  <If when={store.dockLayouts().length > 1}>
                    <IconButton small testID={`dock-layout-delete-${layout().id}`} mark="trash" label={t("dock.deleteLayout")}
                      onPress={() => store.deleteDockLayout(layout().id)} />
                  </If>
                </View>
              )}
            </Each>
            <View class="h-px bg-rule-soft my-1" />
            <Text class="px-2 pt-1 text-(--size-caption) font-semibold text-subtle">{t("dock.saveLayout")}</Text>
            <View class="flex-row items-center gap-2">
              <Input testID="dock-layout-name" size="sm" value={layoutName()} accessibilityLabel={t("dock.layoutName")}
                placeholder={t("dock.layoutName")} onChange={(event) => layoutName.set(event.value)} class="flex-1 min-w-0" />
              <Press variant="primary" row testID="dock-layout-save" label={t("dock.saveLayout")} disabled={!layoutName().trim()}
                onPress={() => {
                  if (!store.saveDockLayout(layoutName())) return;
                  layoutName.set("");
                  layoutOpen.set(false);
                }} class="shrink-0">
                <Text class="text-(--size-label) font-medium">{t("dock.save")}</Text>
              </Press>
            </View>
          </View>
        </Popover>
        <IconButton small testID="right-layout-reset" mark="reset" disabled={!split()}
          label={t("dock.reset")} onPress={() => store.resetDockLayout()} />
        <If when={props.onToggleWide}>
          <IconButton small testID="right-wide-toggle" mark={props.wide ? "shrink" : "expand"}
            label={props.wide ? t("workspace.restoreWidth") : t("workspace.expandWidth")} onPress={() => props.onToggleWide?.()} />
        </If>
        <IconButton small testID="workspace-close" onPress={props.onClose} label={t("common.close")} mark="×" />
      </View>
      <If when={!store.maximizedDock()} else={<View class="flex-1 min-h-0" />}>
        <DockWorkspace store={store} visible={visible()} onOpenInstruction={props.onOpenInstruction} />
      </If>
    </View>
  );
}
