import { Image, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { TitleBar } from "nsh/base";
import { Dot, Glyph, Press, hint, IconButton } from "./atoms";
import { MorphSource, openMorphPage } from "./Morph";
import foveaIcon from "./icons/fovea.svg";
import { InlineTitle } from "./InlineTitle";
import { createKeyedMotion, transitionStyle } from "./motion";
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
  onOpenPalette: () => void;
  onCloseSettings: () => void;
  onOpenWorktree: () => void;
  onToggleSidebar: () => void;
  onToggleRight: () => void;
  onOpenHome: () => void;
  onOpenConnect: () => void;
  onOpenThink: () => void;
  onOpenStash: () => void;
  onOpenBranch: () => void;
  onOpenDirective: () => void;
}

export function Topbar(props: TopbarProps) {
  const store = props.store;
  const title = () => store.conversation()?.title ?? t("topbar.newChat");
  const renameTarget = signal<string | null>(null);
  const parent = () => store.parentOf() ?? store.conversations().find((line) => line.id === store.draftParentId());
  const online = () => store.connection() === "online";

  const pathKey = () => {
    const home = store.homeId() ?? "";
    const conversation = store.conversationId();
    if (conversation !== null) return `conversation:${home}:${conversation}`;
    const draftParent = store.draftParentId();
    return draftParent !== null ? `draft:${home}:${draftParent}` : `none:${home}`;
  };
  // Only a real location change moves the path; list refreshes update titles in place.
  const pathMotion = createKeyedMotion(pathKey, { intent: "drop", speed: "fast", playInitial: true });

  const showBrand = () => !props.compact && (props.sidebarVisible || props.settingsOpen);
  return (
    <TitleBar
      class="shrink-0 bg-background border-b border-rule-soft"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <View class="w-full flex-row items-center" style={{ height: 48 }}>
        <If when={showBrand()}>
          <View
            class="shrink-0 flex-row items-center gap-[9px] px-[16px] bg-sidebar"
            style={{ width: props.sidebarWidth, height: "100%" }}
          >
            <View class="w-[26px] h-[26px] rounded-(--radius-control) items-center justify-center bg-ink">
              <Image src={foveaIcon} class="w-[21px] h-[21px] tint-current text-background" accessible={false} />
            </View>
            <Text class="text-(--size-title) font-semibold tracking-[-0.02em] text-ink">Fovea</Text>
          </View>
        </If>

        <View class={`flex-1 min-w-0 flex-row items-center ${props.compact ? "gap-[2px] px-[6px]" : "gap-[4px] px-[12px]"}`} style={{ height: "100%" }}>
          <If when={props.settingsOpen}>
            <IconButton testID="settings-close" mark="←" label={t("settings.nav.back")} onPress={props.onCloseSettings} />
            <Text class="text-(--size-title) font-semibold text-ink">{t("settings.title")}</Text>
          </If>
          <If when={!props.settingsOpen}>
            <IconButton
              testID="toggle-sidebar"
              onPress={props.onToggleSidebar}
              mark={props.compact || !props.sidebarVisible ? "☰" : "◧"}
              label={props.compact || !props.sidebarVisible ? t("a11y.showSidebar") : t("a11y.hideSidebar")}
            />

            <If when={online()}>
              <MorphSource
                id="topbar:home"
                class={props.compact ? "shrink min-w-0 max-w-[18%] flex-row items-center" : "shrink min-w-0 max-w-[30%] flex-row items-center"}
              >
                <Press
                  onPress={() => openMorphPage("topbar:home", props.onOpenHome)}
                  testID="home-chip"
                  label={`${t("a11y.switchHome")} · ${store.home()?.name ?? ""}`}
                  tooltip={hint(`${t("a11y.switchHome")} · ${store.home()?.name ?? ""}`)}
                  class={props.compact ? "h-[32px] px-[4px]" : "h-[32px] px-[8px] gap-[5px] min-w-0 justify-start"}
                >
                  <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {store.home()?.name ?? t("settings.home.disconnected")}
                  </Text>
                  <If when={!props.compact}><Glyph mark="▾" /></If>
                </Press>
              </MorphSource>

              <Text class="text-(--size-caption) text-subtle">/</Text>
            </If>

            <View testID="topbar-path" class="flex-row items-center gap-[4px] min-w-0 flex-1 pr-[2px]" style={pathMotion.style}>
              <If when={parent()}>
                <Press
                  testID="parent-line"
                  label={t("a11y.backToParent")}
                  tooltip={hint(t("a11y.backToParent"))}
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
                <InlineTitle
                  testID="rename-branch-title"
                  inputTestID="rename-branch-input"
                  label={t("a11y.renameBranch")}
                  value={title}
                  onStart={() => renameTarget.set(store.conversationId())}
                  onSave={(next) => {
                    const id = renameTarget() ?? store.conversationId();
                    renameTarget.set(null);
                    return id ? store.renameConversation(id, next) : false;
                  }}
                />
              </If>
            </View>

            <IconButton
              testID="top-search"
              mark="⌕"
              label={t("sidebar.commands")}
              onPress={props.onOpenPalette}
            />

            <If when={!props.compact && !props.sidebarVisible}>
              <If when={online()}>
                <MorphSource id="topbar:branch" class="shrink-0 flex-row items-center">
                  <IconButton
                    testID="new-branch-top"
                    mark="＋"
                    label={t("a11y.newBranch")}
                    onPress={() => openMorphPage("topbar:branch", props.onOpenBranch)}
                  />
                </MorphSource>
              </If>
              <MorphSource id="topbar:think" class="shrink-0 flex-row items-center">
                  <IconButton
                    testID="top-think"
                    mark="✳"
                    label={t("dialog.think.title")}
                    onPress={() => openMorphPage("topbar:think", props.onOpenThink)}
                  />
                </MorphSource>
              <MorphSource id="topbar:stash" class="shrink-0 flex-row items-center">
                  <IconButton
                    testID="top-stash"
                    mark="bookmark"
                    label={t("dialog.stash.title")}
                    onPress={() => openMorphPage("topbar:stash", props.onOpenStash)}
                  />
                </MorphSource>
              <MorphSource id="topbar:directive" class="shrink-0 flex-row items-center">
                  <IconButton
                    testID="top-directive"
                    mark="◇"
                    label={t("dialog.directive.title")}
                    onPress={() => openMorphPage("topbar:directive", props.onOpenDirective)}
                  />
                </MorphSource>
            </If>
            <If when={online()}>
              <MorphSource id="topbar:worktree" class="shrink-0 flex-row items-center">
                <IconButton
                  testID="open-worktree"
                  mark="⑃"
                  label={t("a11y.openWorktree")}
                  onPress={() => openMorphPage("topbar:worktree", props.onOpenWorktree)}
                />
              </MorphSource>
            </If>
            <If when={online() && store.conversation()}>
              <IconButton testID="quick-fork" mark="⑂" label={t("a11y.newChildBranch")} onPress={() => store.beginBranch()} />
            </If>

            <View class="w-px h-[16px] bg-rule mx-[4px]" />
            <IconButton
              mark="focus"
              label={props.spotlight ? t("topbar.exitFocus") : t("topbar.focus")}
              selected={props.spotlight}
              testID="toggle-spotlight"
              onPress={props.onToggleSpotlight}
            />
            <If when={store.conversation() || props.rightOpen}>
              <IconButton mark="◫" label={t("workspace.title")} selected={props.rightOpen}
                testID="toggle-right" onPress={props.onToggleRight} />
            </If>

            <If when={!online() && store.localDaemon().state !== "starting"}>
              <MorphSource id="topbar:connect" class="flex-row items-center">
                <Press
                  onPress={() => openMorphPage("topbar:connect", props.onOpenConnect)}
                  label={t("a11y.connect")}
                  testID="connection"
                  tooltip={hint(
                    store.connection() === "connecting"
                      ? t("dialog.connect.connecting")
                      : t("dialog.connect.title"),
                  )}
                  class="h-[32px] px-[9px] gap-[6px] rounded-full"
                >
                  <Dot tone={store.connection() === "connecting" ? "run" : "idle"} />
                  <Text class="text-(--size-label) text-muted-foreground">
                    {store.connection() === "connecting" ? t("dialog.connect.connecting") : t("dialog.connect.connect")}
                  </Text>
                </Press>
              </MorphSource>
            </If>
          </If>
        </View>
      </View>
    </TitleBar>
  );
}
