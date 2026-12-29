import { Text, View } from "nsh";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { splitKey } from "../model";
import type { RunNote } from "../model";
import type { FoveaStore } from "../store";

export interface SidebarProps {
  store: FoveaStore;
  onOpenBranch: () => void;
  onOpenThink: () => void;
  onOpenStash: () => void;
  onOpenConnect: () => void;
  onOpenHome: () => void;
  onNavigate?: () => void;
  compact?: boolean;
}

export function Sidebar(props: SidebarProps) {
  const store = props.store;

  const running = () => {
    const home = store.homeId();
    if (!home) return [] as { id: string; title: string }[];
    return Object.values(store.runs())
      .filter((run) => run.homeId === home)
      .map((run) => ({
        id: run.conversationId,
        title:
          store.conversations().find((item) => item.id === run.conversationId)?.title ??
          run.conversationId,
      }));
  };

  const troubled = () => {
    const home = store.homeId();
    if (!home) return [] as { id: string; title: string; notes: RunNote[] }[];
    const notes = store.notes();
    const result: { id: string; title: string; notes: RunNote[] }[] = [];
    for (const [key, list] of Object.entries(notes)) {
      const parsed = splitKey(key);
      if (!parsed || parsed.homeId !== home) continue;
      const interesting = list.filter((note) => note.kind === "error" || note.kind === "disconnected");
      if (interesting.length === 0) continue;
      result.push({
        id: parsed.conversationId,
        title:
          store.conversations().find((item) => item.id === parsed.conversationId)?.title ??
          parsed.conversationId,
        notes: interesting,
      });
    }
    return result;
  };

  const homeName = () => store.home()?.name ?? "未连接";
  const isOnline = () => store.connection() === "online";

  const jump = (conversationId: string) => {
    void store.selectConversation(conversationId);
    props.onNavigate?.();
  };

  return (
    <View class="flex-1 min-h-0 flex-col px-3 pt-4 pb-3 gap-[10px]" style={{ backgroundColor: "transparent" }}>
      {/* brand + home */}
      <View class="flex-row items-center gap-[8px] px-[6px]">
        <View class="w-[26px] h-[26px] items-center justify-center rounded-[8px] bg-ink">
          <Text class="text-[13px] text-background font-semibold">◉</Text>
        </View>
        <Text class="text-[14.5px] font-semibold tracking-[-0.02em] text-ink">fovea</Text>
        <View class="flex-1" />
        <Badge text={isOnline() ? "本机" : "离线"} tone={isOnline() ? "plain" : "warn"} />
      </View>

      <Press
        onPress={props.onOpenHome}
        testID="home-switcher"
        label="切换 Home"
        class="h-[30px] px-[9px] justify-start bg-surface border border-rule-soft"
      >
        <Glyph mark="⌂" />
        <Text class="ml-[7px] text-[11.5px] text-ink flex-1" style={{ numberOfLines: 1 }}>
          {homeName()}
        </Text>
        <Text class="text-[10px] text-muted-2">▾</Text>
      </Press>

      <Press
        onPress={props.onOpenBranch}
        testID="new-branch"
        label="新建空白分支"
        class="h-[32px] px-[9px] justify-start border border-rule-soft bg-card"
      >
        <Glyph mark="＋" />
        <Text class="ml-[7px] text-[11.5px] text-ink flex-1">新分支</Text>
        <Text class="text-[9.5px] text-muted-2 font-mono">空白</Text>
      </Press>

      <View class="flex-1 min-h-0">
        <View class="flex-col gap-[3px] px-[4px] pb-2">
          {running().length > 0 ? (
            <View class="flex-col gap-[2px] mb-1">
              <View class="flex-row items-center gap-[5px] px-[6px] py-[3px]">
                <Text class="text-[10px] font-mono text-muted">进行中</Text>
                <View class="flex-1" />
                <Text class="text-[10px] font-mono text-muted-2">{running().length}</Text>
              </View>
              <Each of={running()} key={(item) => item.id}>
                {(item) => (
                  <Press
                    onPress={() => jump(item().id)}
                    class="h-[26px] px-[8px] justify-start"
                  >
                    <Dot tone="run" />
                    <Text class="ml-[7px] text-[11px] text-muted flex-1" style={{ numberOfLines: 1 }}>
                      {item().title}
                    </Text>
                  </Press>
                )}
              </Each>
            </View>
          ) : null}

          {troubled().length > 0 ? (
            <View class="flex-col gap-[2px] mb-1">
              <View class="flex-row items-center gap-[5px] px-[6px] py-[3px]">
                <Text class="text-[10px] font-mono text-warn">需要你看一眼</Text>
                <View class="flex-1" />
                <Text class="text-[10px] font-mono text-warn">{troubled().length}</Text>
              </View>
              <Each of={troubled()} key={(item) => item.id}>
                {(item) => (
                  <Press
                    onPress={() => jump(item().id)}
                    class="px-[8px] py-[5px] justify-start bg-warn-bg"
                  >
                    <Dot tone="error" />
                    <View class="ml-[7px] flex-1 flex-col">
                      <Text class="text-[11px] text-ink" style={{ numberOfLines: 1 }}>
                        {item().title}
                      </Text>
                      <Text class="text-[9.5px] text-warn" style={{ numberOfLines: 1 }}>
                        {item().notes[0]?.message ?? "运行失败"}
                      </Text>
                    </View>
                  </Press>
                )}
              </Each>
            </View>
          ) : null}
        </View>

        <View class="flex-row items-center px-[6px] py-[5px]">
          <Text class="text-[10px] font-mono text-muted-2 flex-1">工作</Text>
          <Text class="text-[10px] font-mono text-muted-2">{store.conversations().length}</Text>
        </View>
        <View class="flex-col gap-[1px]">
          <Each of={store.tree()} key={(node) => node.conversation.id}>
            {(node) => {
              const active = () => store.conversationId() === node().conversation.id;
              const unseen = () => store.unseenCount(node().conversation);
              const hasRun = () => Boolean(store.runFor(node().conversation.id));
              const hasError = () =>
                store
                  .notesFor(node().conversation.id)
                  .some((note) => note.kind === "error" || note.kind === "disconnected");
              return (
                <Press
                  onPress={() => jump(node().conversation.id)}
                  class={`min-h-[28px] px-[8px] justify-start ${active() ? "bg-surface" : ""}`}
                >
                  <View
                    class="flex-row items-center flex-1"
                    style={{ paddingLeft: node().depth > 0 ? Math.min(node().depth, 6) * 13 : 0 }}
                  >
                    {node().depth > 0 ? <Text class="text-[10px] text-muted-2 mr-[5px]">└</Text> : null}
                    <Dot
                      tone={hasError() ? "error" : hasRun() ? "run" : active() ? "ok" : "idle"}
                      class={active() ? "" : "opacity-60"}
                    />
                    <Text
                      class={`ml-[7px] flex-1 text-[11.5px] ${active() ? "text-ink" : "text-muted"}`}
                      style={{ numberOfLines: 1 }}
                    >
                      {node().conversation.title}
                    </Text>
                    {unseen() > 0 && !active() ? (
                      <Text class="text-[9.5px] font-mono text-muted-2">{unseen()}</Text>
                    ) : null}
                  </View>
                </Press>
              );
            }}
          </Each>
          {store.conversations().length === 0 ? (
            <View class="px-[8px] py-[6px]">
              <Text class="text-[10.5px] text-muted-2 leading-[1.6]">
                {isOnline() ? "这个 Home 还没有分支。写下第一句话，或新建空白分支。" : "连上 fovead 后，这里会出现你的分支。"}
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      <View class="flex-col gap-[2px]">
        {store.stash().length > 0 ? (
          <Press
            onPress={props.onOpenStash}
            class="px-[8px] py-[6px] justify-start"
            testID="open-stash"
          >
            <Glyph mark="◫" />
            <Text class="ml-[7px] text-[11px] text-muted flex-1">暂存</Text>
            <Text class="text-[10px] font-mono text-muted-2">{store.stash().length}</Text>
          </Press>
        ) : null}
        <Press onPress={props.onOpenThink} class="px-[8px] py-[6px] justify-start" testID="open-think">
          <Glyph mark="✳" />
          <Text class="ml-[7px] text-[11px] text-muted flex-1">沉思</Text>
          <Text class="text-[9.5px] font-mono text-muted-2">本地</Text>
        </Press>
        <Press onPress={() => store.cycleTheme()} class="px-[8px] py-[6px] justify-start">
          <Glyph mark={store.theme() === "dark" ? "☾" : "☀"} />
          <Text class="ml-[7px] text-[11px] text-muted flex-1">外观</Text>
          <Text class="text-[9.5px] font-mono text-muted-2">
            {store.theme() === "system" ? "跟随系统" : store.theme() === "dark" ? "深色" : "浅色"}
          </Text>
        </Press>
        <Press
          onPress={props.onOpenConnect}
          class="px-[8px] py-[6px] justify-start"
          testID="open-connect"
        >
          <Dot tone={isOnline() ? "ok" : store.connection() === "connecting" ? "run" : "idle"} />
          <Text class="ml-[7px] text-[11px] text-muted flex-1" style={{ numberOfLines: 1 }}>
            {isOnline() ? `在线 · ${store.endpoint()}` : store.connection() === "connecting" ? "正在连接…" : "连接 fovead"}
          </Text>
        </Press>
      </View>
    </View>
  );
}
