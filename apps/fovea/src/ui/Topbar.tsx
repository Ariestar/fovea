import { createMotion, effect, Text, View } from "nsh";
import { Dot, Glyph, Press } from "./atoms";
import { motionSpec, transitionStyle } from "./motion";
import type { FoveaStore } from "../store";

export interface TopbarProps {
  store: FoveaStore;
  compact: boolean;
  sidebarVisible: boolean;
  rightOpen: boolean;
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
  const title = () => store.conversation()?.title ?? "新对话";
  const parent = () => store.parentOf() ?? store.conversations().find(line => line.id === store.draftParentId());
  const online = () => store.connection() === "online";

  const pathMotion = createMotion({ initial: { opacity: 0, translateY: -2 } });
  effect(() => {
    store.key();
    store.parentOf();
    store.conversation();
    void pathMotion.play(motionSpec("drop", "fast", true));
  });

  return (
    <View
      class="h-[52px] flex-row items-center gap-(--space-row) px-4 bg-background"
      style={transitionStyle("background-color", "normal")}
    >
      <If
        when={props.compact || !props.sidebarVisible}
        else={
          <Press
            onPress={props.onToggleSidebar}
            label="收起侧栏"
            testID="toggle-sidebar"
            class="w-[28px] h-[28px]"
          >
            <Glyph mark="◧" />
          </Press>
        }
      >
        <Press
          onPress={props.onToggleSidebar}
          label="打开侧栏"
          testID="toggle-sidebar"
          class="w-[28px] h-[28px]"
        >
          <Glyph mark="☰" />
        </Press>
      </If>

      <If when={online()}>
      <Press
        onPress={props.onOpenHome}
        testID="home-chip"
        label="切换 Home"
        class="h-[32px] px-2 min-w-0 max-w-[40%]"
      >
        <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
          {store.home()?.name ?? "未连接"}
        </Text>
        <Text class="ml-[4px] text-(--size-caption) text-subtle">▾</Text>
      </Press>

      <Text class="text-(--size-caption) text-subtle">/</Text>
      </If>

      <View class="flex-row items-center gap-[6px] min-w-0 flex-1" style={pathMotion.style}>
        <If when={parent()}>
          <Press testID="parent-line" label="返回上级分支" class="h-[32px] max-w-[45%] px-1"
            onPress={() => { const source = parent(); if (source) void store.selectConversation(source.id); }}>
            <Text class="text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
              {props.compact ? "←" : parent()?.title}
            </Text>
          </Press>
          <Text class="text-(--size-caption) text-subtle">/</Text>
        </If>
        <Text class="shrink min-w-0 text-(--size-body) font-semibold text-ink" style={{ numberOfLines: 1 }}>
          {title()}
        </Text>
      </View>

      <If when={!props.compact && !props.sidebarVisible}>
        <If when={online()}>
          <Press onPress={props.onOpenBranch} label="新分支" testID="new-branch-top" class="w-[32px] h-[32px]"><Glyph mark="＋" /></Press>
        </If>
        <Press onPress={props.onOpenThink} label="Contemplate" testID="top-think" class="w-[32px] h-[32px]"><Glyph mark="✳" /></Press>
        <Press onPress={props.onOpenStash} label="Park a thought" testID="top-stash" class="w-[32px] h-[32px]"><Glyph mark="◫" /></Press>
        <Press onPress={props.onOpenDirective} label="New directive" testID="top-directive" class="w-[32px] h-[32px]"><Glyph mark="◇" /></Press>
      </If>
      <If when={online() && store.conversation()}>
        <Press testID="quick-fork" onPress={() => store.beginBranch()} label="新建空白子分支" class="w-[34px] h-[34px]">
          <Glyph mark="⑂" />
        </Press>
      </If>
      <If when={store.conversation() || props.rightOpen}>
        <Press onPress={props.onToggleRight} label="上下文与证据" testID="toggle-right"
          class={`w-[34px] h-[34px] ${props.rightOpen ? "bg-surface" : ""}`}>
          <Glyph mark="◫" />
        </Press>
      </If>
      <Press onPress={props.onOpenConnect} label="连接工作环境" testID="connection" class="h-[34px] px-2 gap-2">
        <Dot tone={online() ? "ok" : store.connection() === "connecting" ? "run" : "idle"} />
        <Text class="text-(--size-label) text-muted-foreground">
          {online() ? "在线" : store.connection() === "connecting" ? "连接中" : "连接"}
        </Text>
      </Press>
    </View>
  );
}
