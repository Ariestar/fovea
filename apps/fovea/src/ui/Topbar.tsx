import { createMotion, effect, keymap, Text, View } from "nsh";
import { Tooltip } from "nsh/base";
import { Dot, Glyph, Press } from "./atoms";
import { motionSpec, transitionStyle } from "./motion";
import type { FoveaStore } from "../store";

export interface TopbarProps {
  store: FoveaStore;
  compact: boolean;
  sidebarVisible: boolean;
  rightOpen: boolean;
  spotlight: boolean;
  onToggleSpotlight: () => void;
  onOpenPalette: () => void;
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
  const title = () => store.conversation()?.title ?? "新对话";
  const parent = () => store.parentOf() ?? store.conversations().find((line) => line.id === store.draftParentId());
  const online = () => store.connection() === "online";
  const searching = () => keymap.label("mod+k");

  const pathMotion = createMotion({ initial: { opacity: 0, translateY: -2 } });
  effect(() => {
    store.key();
    store.parentOf();
    store.conversation();
    void pathMotion.play(motionSpec("drop", "fast", true));
  });

  return (
    <View
      class="h-[52px] flex-row items-center gap-[8px] px-[14px] border-b border-rule-soft bg-background"
      style={transitionStyle("background-color, border-color", "normal")}
    >
      <If
        when={props.compact || !props.sidebarVisible}
        else={
          <Press
            onPress={props.onToggleSidebar}
            label="收起侧栏"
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
          label="打开侧栏"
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
          label="切换 Home"
          tooltip={hint("Switch Home")}
          class="h-[32px] px-[9px] gap-[5px] min-w-0 max-w-[36%] rounded-(--radius-control) border border-rule-soft bg-surface"
        >
          <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {store.home()?.name ?? "未连接"}
          </Text>
          <Glyph mark="▾" />
        </Press>

        <Text class="text-(--size-caption) text-subtle">/</Text>
      </If>

      <View class="flex-row items-center gap-[5px] min-w-0 flex-1" style={pathMotion.style}>
        <If when={parent()}>
          <Press
            testID="parent-line"
            label="返回上级分支"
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
        <Text
          class="shrink min-w-0 text-(--size-body) font-semibold text-ink"
          style={{ numberOfLines: 1 }}
        >
          {title()}
        </Text>
      </View>

      <Press
        onPress={props.onOpenPalette}
        label="Search commands"
        testID="top-search"
        tooltip={hint("Search and run commands")}
        class="h-[32px] px-[9px] gap-[6px] rounded-(--radius-control) border border-rule-soft bg-surface"
      >
        <Glyph mark="⌕" />
        <If when={!props.compact}>
          <Text class="text-(--size-label) text-muted-foreground">Search</Text>
          <View class="ml-[6px] h-[20px] px-[5px] rounded-[5px] border border-rule-soft bg-background items-center justify-center">
            <Text class="text-(--size-caption) font-mono text-subtle">{searching()}</Text>
          </View>
        </If>
      </Press>

      <If when={!props.compact && !props.sidebarVisible}>
        <If when={online()}>
          <Press
            onPress={props.onOpenBranch}
            label="新分支"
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
          label="打开 Worktree"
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
          label="新建空白子分支"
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
        class={`h-[32px] px-[9px] gap-[6px] ${props.spotlight ? "bg-ink" : "border border-rule-soft bg-surface"}`}
      >
        <Glyph mark="✧" class={props.spotlight ? "text-background" : "text-muted-foreground"} />
        <If when={!props.compact}>
          <Text class={`text-(--size-label) ${props.spotlight ? "text-background font-medium" : "text-muted-foreground"}`}>
            Spotlight
          </Text>
        </If>
      </Press>

      <If when={store.conversation() || props.rightOpen}>
        <Press
          onPress={props.onToggleRight}
          label="上下文与证据"
          testID="toggle-right"
          tooltip={hint("Context and evidence")}
          class={`w-[32px] h-[32px] ${props.rightOpen ? "bg-surface" : ""}`}
        >
          <Glyph mark="◫" class="text-muted-foreground" />
        </Press>
      </If>

      <Press
        onPress={props.onOpenConnect}
        label="连接工作环境"
        testID="connection"
        tooltip={hint(online() ? "Connected to the Home" : "Connect to a Home")}
        class="h-[32px] px-[9px] gap-[6px] rounded-full border border-rule-soft bg-surface"
      >
        <Dot tone={online() ? "ok" : store.connection() === "connecting" ? "run" : "idle"} />
        <Text class="text-(--size-label) text-muted-foreground">
          {online() ? "Online" : store.connection() === "connecting" ? "Connecting" : "Connect"}
        </Text>
      </Press>
    </View>
  );
}
