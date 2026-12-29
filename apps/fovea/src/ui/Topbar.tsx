import { Text, View } from "nsh";
import { Dot, Glyph, Press } from "./atoms";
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
}

export function Topbar(props: TopbarProps) {
  const store = props.store;
  const title = () => store.conversation()?.title ?? "新对话";
  const parent = () => store.parentOf();
  const running = () => Object.keys(store.runs()).length;
  const online = () => store.connection() === "online";

  return (
    <View class="h-[46px] flex-row items-center gap-[8px] px-[10px] border-b border-rule bg-background">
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

      <Press
        onPress={props.onOpenHome}
        testID="home-chip"
        label="切换 Home"
        class="h-[26px] px-[7px] border border-rule-soft bg-surface"
      >
        <Text class="text-[10.5px] text-muted" style={{ numberOfLines: 1 }}>
          {store.home()?.name ?? "未连接"}
        </Text>
        <Text class="ml-[4px] text-[9px] text-muted-2">▾</Text>
      </Press>

      <Text class="text-[10px] text-muted-2">/</Text>

      <View class="flex-row items-center gap-[6px] min-w-0">
        <Text class="text-[12.5px] font-semibold text-ink" style={{ numberOfLines: 1 }}>
          {title()}
        </Text>
        <If when={parent()}>
          <Press
            onPress={() => {
              const source = parent();
              if (source) void store.selectConversation(source.id);
            }}
            label="回到来源分支"
            class="h-[22px] px-[6px] bg-surface"
          >
            <Text class="text-[9.5px] font-mono text-muted">← 来源 · {parent()?.title ?? ""}</Text>
          </Press>
        </If>
      </View>

      <If when={running() > 0}>
        <View class="flex-row items-center gap-[5px] ml-[4px]">
          <Dot tone="run" />
          <Text class="text-[10px] font-mono text-muted">{running()} 个回复</Text>
        </View>
      </If>

      <View class="flex-1" />

      <If when={props.compact}>
        <Press
          onPress={props.onToggleRight}
          label="上下文与证据"
          testID="toggle-right"
          class="h-[26px] px-[8px] border border-rule-soft"
        >
          <Glyph mark="◫" />
        </Press>
        <Press
          onPress={props.onOpenThink}
          label="沉思"
          testID="top-think"
          class="h-[26px] px-[8px] border border-rule-soft"
        >
          <Glyph mark="✳" />
        </Press>
      </If>

      <If when={!props.compact}>
        <Press
          onPress={props.onOpenBranch}
          label="新建分支"
          testID="new-branch-top"
          class="h-[26px] px-[8px] bg-surface"
        >
          <Glyph mark="＋" />
          <Text class="ml-[5px] text-[10.5px] text-muted">分支</Text>
        </Press>
        <Press
          onPress={props.onOpenThink}
          label="沉思"
          testID="top-think"
          class="h-[26px] px-[8px]"
        >
          <Glyph mark="✳" />
          <Text class="ml-[5px] text-[10.5px] text-muted">沉思</Text>
        </Press>
        <Press
          onPress={props.onOpenStash}
          label="暂存"
          testID="top-stash"
          class="h-[26px] px-[8px]"
        >
          <Glyph mark="◫" />
          <Text class="ml-[5px] text-[10.5px] text-muted">暂存</Text>
          <If when={store.stash().length > 0}>
            <Text class="ml-[3px] text-[9.5px] font-mono text-muted-2">{store.stash().length}</Text>
          </If>
        </Press>
        <Press
          onPress={props.onToggleRight}
          label="上下文与证据"
          testID="toggle-right"
          class={`h-[26px] px-[8px] ${props.rightOpen ? "bg-surface border border-rule-soft" : ""}`}
        >
          <Glyph mark="◫" />
          <Text class="ml-[5px] text-[10.5px] text-muted">证据</Text>
        </Press>
        <Press onPress={() => store.cycleTheme()} label="切换外观" class="w-[26px] h-[26px]">
          <Glyph mark={store.theme() === "dark" ? "☾" : "☀"} />
        </Press>
      </If>

      <Press
        onPress={props.onOpenConnect}
        label="连接"
        testID="connection"
        class="h-[26px] px-[7px] border border-rule-soft"
      >
        <Dot
          tone={online() ? "ok" : store.connection() === "connecting" ? "run" : "idle"}
        />
        <Text class="ml-[5px] text-[9.5px] font-mono text-muted" style={{ numberOfLines: 1 }}>
          {online() ? "在线" : store.connection() === "connecting" ? "连接中" : "离线"}
        </Text>
      </Press>
    </View>
  );
}
