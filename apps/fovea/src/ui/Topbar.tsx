import { createMotion, effect, Image, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { TitleBar, Tooltip } from "nsh/base";
import { Dot, Glyph, Press } from "./atoms";
import foveaIcon from "./icons/fovea.svg";
import { motionSpec, transitionStyle } from "./motion";
import type { FoveaStore } from "../store";

export interface TopbarProps {
  store: FoveaStore;
  compact: boolean;
  sidebarVisible: boolean;
  settingsOpen: boolean;
  rightOpen: boolean;
  spotlight: boolean;
  sidebarWidth: number;
  onToggleSpotlight: () => void;
  onOpenPalette: (centerX: number | null) => void;
  onOpenWorktree: () => void;
  onToggleSidebar: () => void;
  onToggleRight: () => void;
  onOpenHome: () => void;
  onOpenConnect: () => void;
  onOpenThink: () => void;
  onOpenStash: () => void;
  onOpenBranch: () => void;
  onOpenDirective: () => void;
  onRenameBranch: () => void;
}

function hint(text: string) {
  return (
    <Tooltip
      delay={500}
      class="px-[8px] py-[4px] rounded-(--radius-control) border border-rule bg-popover"
    >
      <Text class="text-(--size-caption) text-ink">{text}</Text>
    </Tooltip>
  );
}

export function Topbar(props: TopbarProps) {
  const store = props.store;
  const title = () => store.conversation()?.title ?? t("topbar.newChat");
  const parent = () => store.parentOf() ?? store.conversations().find((line) => line.id === store.draftParentId());
  const online = () => store.connection() === "online";
  let searchCenter: number | null = null;

  const pathMotion = createMotion({ initial: { opacity: 0, translateY: -2 } });
  const pathKey = () => {
    const home = store.homeId() ?? "";
    const conversation = store.conversationId();
    if (conversation !== null) return `conversation:${home}:${conversation}`;
    const draftParent = store.draftParentId();
    return draftParent !== null ? `draft:${home}:${draftParent}` : `none:${home}`;
  };
  let shownPath = "";
  effect(() => {
    // Only a real location change moves the path. Background refreshes of the
    // conversation list update titles in place without replaying the entrance.
    const next = pathKey();
    if (next === shownPath) return;
    shownPath = next;
    void pathMotion.play(motionSpec("drop", "fast", true));
  });

  const showBrand = () => !props.compact && (props.sidebarVisible || props.settingsOpen);
  return (
    <TitleBar
      class="shrink-0 bg-background border-b border-rule-soft"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <View class="w-full flex-row items-center" style={{ height: 48 }}>
        <If when={showBrand()}>
          <View
            class="shrink-0 flex-row items-center gap-[8px] px-[18px] bg-sidebar"
            style={{ width: props.sidebarWidth, height: "100%" }}
          >
            <Image src={foveaIcon} class="w-[24px] h-[24px] tint-current text-ink" accessible={false} />
            <Text class="text-(--size-title) font-semibold tracking-[-0.02em] text-ink">Fovea</Text>
          </View>
        </If>

        <View class="flex-1 min-w-0 flex-row items-center gap-[6px] px-[14px]" style={{ height: "100%" }}>
          <If when={props.settingsOpen}>
            <View class="flex-1" />
          </If>
          <If when={!props.settingsOpen}>
            <If
              when={props.compact || !props.sidebarVisible}
              else={
                <Press
                  onPress={props.onToggleSidebar}
                  label={t("a11y.hideSidebar")}
                  testID="toggle-sidebar"
                  tooltip={hint("Hide sidebar")}
                  class="w-[32px] h-[32px]"
                >
                  <Glyph mark="◧" class="text-muted-foreground" />
                </Press>
              }
            >
              <Press
                onPress={props.onToggleSidebar}
                label={t("a11y.showSidebar")}
                testID="toggle-sidebar"
                tooltip={hint("Show sidebar")}
                class="w-[32px] h-[32px]"
              >
                <Glyph mark="☰" class="text-muted-foreground" />
              </Press>
            </If>

            <If when={online()}>
              <Press
                onPress={props.onOpenHome}
                testID="home-chip"
                label={t("a11y.switchHome")}
                tooltip={hint("Switch Home")}
                class="h-[32px] px-[8px] gap-[5px] min-w-0 max-w-[36%] justify-start"
              >
                <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {store.home()?.name ?? t("settings.home.disconnected")}
                </Text>
                <Glyph mark="▾" />
              </Press>

              <Text class="text-(--size-caption) text-subtle">/</Text>
            </If>

            <View testID="topbar-path" class="flex-row items-center gap-[5px] min-w-0 flex-1" style={pathMotion.style}>
              <If when={parent()}>
                <Press
                  testID="parent-line"
                  label={t("a11y.backToParent")}
                  tooltip={hint("Back to parent branch")}
                  class="h-[32px] max-w-[38%] px-[6px]"
                  onPress={() => {
                    const source = parent();
                    if (source) void store.selectConversation(source.id);
                  }}
                >
                  <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {props.compact ? "←" : parent()?.title}
                  </Text>
                </Press>
                <Text class="text-(--size-caption) text-subtle">/</Text>
              </If>
              <If
                when={store.conversationId() !== null}
                else={
                  <Text
                    class="shrink min-w-0 text-(--size-body) font-semibold text-ink"
                    style={{ numberOfLines: 1 }}
                  >
                    {title()}
                  </Text>
                }
              >
                <Press
                  testID="rename-branch-title"
                  label={t("a11y.renameBranch")}
                  tooltip={hint("Rename branch")}
                  onPress={props.onRenameBranch}
                  class="h-[32px] max-w-full min-w-0 px-[5px] rounded-(--radius-control) hover:bg-hover/60"
                  style={transitionStyle("background-color", "fast")}
                >
                  <Text
                    class="min-w-0 text-(--size-body) font-semibold text-ink"
                    style={{ numberOfLines: 1 }}
                  >
                    {title()}
                  </Text>
                </Press>
              </If>
            </View>

            <View onLayout={({ bounds }) => { searchCenter = bounds.origin.x + bounds.size.width / 2; }}>
              <Press
                onPress={() => props.onOpenPalette(searchCenter)}
                label="Search commands"
                testID="top-search"
                tooltip={hint("Search and run commands")}
                class="w-[32px] h-[32px]"
              >
                <Glyph mark="⌕" />
              </Press>
            </View>

            <If when={!props.compact && !props.sidebarVisible}>
              <If when={online()}>
                <Press
                  onPress={props.onOpenBranch}
                  label={t("a11y.newBranch")}
                  testID="new-branch-top"
                  tooltip={hint("New blank branch")}
                  class="w-[32px] h-[32px]"
                >
                  <Glyph mark="＋" class="text-muted-foreground" />
                </Press>
              </If>
              <Press onPress={props.onOpenThink} label="Contemplate" testID="top-think" tooltip={hint("Contemplate (T)")} class="w-[32px] h-[32px]">
                <Glyph mark="✳" class="text-muted-foreground" />
              </Press>
              <Press onPress={props.onOpenStash} label="Park a thought" testID="top-stash" tooltip={hint("Park a thought (P)")} class="w-[32px] h-[32px]">
                <Glyph mark="◫" class="text-muted-foreground" />
              </Press>
              <Press onPress={props.onOpenDirective} label="New directive" testID="top-directive" tooltip={hint("New directive")} class="w-[32px] h-[32px]">
                <Glyph mark="◇" class="text-muted-foreground" />
              </Press>
            </If>

            <If when={online()}>
              <Press
                testID="open-worktree"
                onPress={props.onOpenWorktree}
                label={t("a11y.openWorktree")}
                tooltip={hint("Worktree overview")}
                class="w-[32px] h-[32px]"
              >
                <Glyph mark="⑃" class="text-muted-foreground" />
              </Press>
            </If>

            <If when={online() && store.conversation()}>
              <Press
                testID="quick-fork"
                onPress={() => store.beginBranch()}
                label={t("a11y.newChildBranch")}
                tooltip={hint("New child branch")}
                class="w-[32px] h-[32px]"
              >
                <Glyph mark="⑂" class="text-muted-foreground" />
              </Press>
            </If>

            <Press
              onPress={props.onToggleSpotlight}
              label={props.spotlight ? "退出 Spotlight" : "Spotlight"}
              testID="toggle-spotlight"
              tooltip={hint(props.spotlight ? "Exit Spotlight (F)" : "Spotlight — focus on the conversation (F)")}
              class={`w-[32px] h-[32px] ${props.spotlight ? "bg-surface" : ""}`}
            >
              <Glyph mark="✧" class={props.spotlight ? "text-ink" : "text-muted-foreground"} />
            </Press>

            <If when={store.conversation() || props.rightOpen}>
              <Press
                onPress={props.onToggleRight}
                label="Workspace"
                testID="toggle-right"
                tooltip={hint("Toggle workspace")}
                class={`w-[32px] h-[32px] ${props.rightOpen ? "bg-surface" : ""}`}
              >
                <Glyph mark="◫" class="text-muted-foreground" />
              </Press>
            </If>

            <If when={!online() && store.localDaemon().state !== "starting"}>
              <Press
                onPress={props.onOpenConnect}
                label={t("a11y.connect")}
                testID="connection"
                tooltip={hint(
                  store.connection() === "connecting"
                    ? "Connecting to a Home"
                    : "Connect to a Home",
                )}
                class="h-[32px] px-[9px] gap-[6px] rounded-full"
              >
                <Dot tone={store.connection() === "connecting" ? "run" : "idle"} />
                <Text class="text-(--size-label) text-muted-foreground">
                  {store.connection() === "connecting" ? "Connecting" : "Connect"}
                </Text>
              </Press>
            </If>
          </If>
        </View>
      </View>
    </TitleBar>
  );
}
