import { Image, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { TitleBar } from "nsh/base";
import { Glyph, Press, hint, IconButton } from "./atoms";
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
            class="shrink-0 flex-row items-center gap-2 px-4 bg-sidebar"
            style={{ width: props.sidebarWidth, height: "100%" }}
          >
            <View class="w-7 h-7 rounded-(--radius-control) items-center justify-center bg-primary">
              <Image src={foveaIcon} class="w-5 h-5 tint-current text-primary-foreground" accessible={false} />
            </View>
            <Text class="text-(--size-title) font-semibold tracking-[-0.02em] text-ink">Fovea</Text>
          </View>
        </If>

        <View class={`flex-1 min-w-0 flex-row items-center ${props.compact ? "gap-0.5 px-2" : "gap-1 px-3"}`} style={{ height: "100%" }}>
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
                  class={props.compact ? "h-7 px-1" : "h-7 px-2 gap-1 min-w-0 justify-start rounded-(--radius-control)"}
                >
                  <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {store.home()?.name ?? t("settings.home.disconnected")}
                  </Text>
                  <If when={!props.compact}><Glyph mark="▾" /></If>
                </Press>
              </MorphSource>

              <Text class="text-(--size-caption) text-subtle">/</Text>
            </If>

            <View testID="topbar-path" class="flex-row items-center gap-1 min-w-0 flex-1 pr-0.5" style={pathMotion.style}>
              <If when={parent()}>
                <Press
                  testID="parent-line"
                  label={t("a11y.backToParent")}
                  tooltip={hint(t("a11y.backToParent"))}
                  class="h-7 max-w-[38%] px-1.5 rounded-(--radius-control)"
                  onPress={() => {
                    const source = parent();
                    if (source) void store.selectConversation(source.id);
                  }}
                >
                  <If when={props.compact} else={
                    <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>{parent()?.title}</Text>
                  }>
                    <Glyph mark="←" />
                  </If>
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

            <If when={props.compact || !props.sidebarVisible}>
              <IconButton
                testID="top-search"
                mark="⌕"
                label={t("sidebar.commands")}
                onPress={props.onOpenPalette}
              />
            </If>

            <If when={!props.compact && !props.sidebarVisible}>
              <If when={online()}>
                <IconButton
                  testID="new-branch-top"
                  mark="＋"
                  label={t("a11y.newBranch")}
                  onPress={props.onOpenBranch}
                />
              </If>
              <IconButton
                testID="top-think"
                mark="✳"
                label={t("dialog.think.title")}
                onPress={props.onOpenThink}
              />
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

            <If when={online() && store.conversation()}>
              <IconButton testID="quick-fork" mark="⑂" label={t("a11y.newChildBranch")} onPress={() => store.beginBranch()} />
            </If>

            <View class="w-px h-4 bg-rule mx-1" />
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
                  class="h-8 px-2.5 gap-1.5 rounded-full border border-rule-soft bg-card"
                >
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
