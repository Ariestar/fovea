import { signal, Text, View } from "nsh";
import { Scroll } from "nsh";
import { Dot, Glyph, Hairline, Press } from "./atoms";
import { shortId } from "../model";
import type { FoveaStore } from "../store";

export interface RightPanelProps {
  store: FoveaStore;
  onClose: () => void;
}

export function RightPanel(props: RightPanelProps) {
  const store = props.store;
  const expanded = signal(false);
  const conversation = () => store.conversation();
  const context = () => {
    const key = store.key();
    return key ? store.branchContexts()[key] ?? null : null;
  };
  const run = () => store.currentRun();
  const notes = () => store.notesFor();
  const serverMessages = () => store.currentMessages();
  const visibleContext = () => {
    const picked = context()?.picked ?? [];
    return expanded() ? picked : picked.slice(0, 4);
  };

  return (
    <View class="flex-1 min-h-0 flex-col bg-canvas border-l border-rule">
      <View class="h-[46px] flex-row items-center gap-[7px] px-[12px] border-b border-rule">
        <Glyph mark="◫" />
        <Text class="text-[11px] font-semibold text-ink flex-1">上下文与证据</Text>
        <Press onPress={props.onClose} label="关闭上下文" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <Scroll class="flex-1" contentClass="px-[12px] py-[12px]" scrollbar>
        <View class="flex-col gap-[14px]">
          <View class="flex-col gap-[6px]">
            <Text class="text-[9.5px] font-mono text-muted-2">会话</Text>
            <Text class="text-[12px] text-ink font-medium" style={{ numberOfLines: 3 }}>
              {conversation()?.title ?? "还没有分支"}
            </Text>
            <View class="flex-col gap-[3px]">
              <KeyValue k="Home" v={store.home()?.name ?? "未连接"} />
              <KeyValue k="分支" v={conversation() ? shortId(conversation()?.id ?? "") : "—"} />
              <KeyValue k="消息" v={`${serverMessages().length} 条已保存`} />
              <If when={conversation()?.parentId}>
                <View class="flex-row items-start gap-[6px]">
                  <Text class="text-[9.5px] font-mono text-muted-2 w-[44px]">来源</Text>
                  <Press
                    onPress={() => {
                      const parent = store.parentOf();
                      if (parent) void store.selectConversation(parent.id);
                    }}
                    class="flex-1 justify-start"
                  >
                    <Text class="text-[10px] text-ink" style={{ numberOfLines: 2 }}>
                      ← {store.parentOf()?.title ?? "来源分支"}
                    </Text>
                  </Press>
                </View>
              </If>
            </View>
          </View>

          <Hairline />

          <View class="flex-col gap-[6px]">
            <View class="flex-row items-center gap-[5px]">
              <Text class="text-[9.5px] font-mono text-muted-2 flex-1">来源上下文</Text>
              <If when={context()}>
                <Text class="text-[9.5px] font-mono text-muted-2">
                  {context()?.picked.length ?? 0} / {(context()?.picked.length ?? 0) + (context()?.missing ?? 0)}
                </Text>
              </If>
            </View>
            <If
              when={context()}
              else={
                <Text class="text-[10px] text-muted leading-[1.6]">
                  {conversation()?.parentId
                    ? "正在读取来源分支的选中上下文；原对话不受影响。"
                    : "这是一条根分支：没有复制任何历史，也不占用仓库。"}
                </Text>
              }
            >
              <Text class="text-[10px] text-muted leading-[1.6]">
                分叉时选中的 {context()?.picked.length ?? 0} 条原文来自「{context()?.parentTitle ?? ""}」，只作参考，不复制整段历史。
              </Text>
              <Each of={visibleContext()} key={(message) => message.id}>
                {(message) => (
                  <View class="rounded-[8px] border border-rule-soft bg-card px-[8px] py-[6px]">
                    <Text class="text-[8.5px] font-mono text-muted-2 mb-[2px]">
                      {message().role === "user" ? "你 · 来源" : "Agent · 来源"}
                    </Text>
                    <Text class="text-[10.5px] leading-[1.6] text-muted" style={{ numberOfLines: 6 }}>
                      {message().text}
                    </Text>
                  </View>
                )}
              </Each>
              <If when={(context()?.picked.length ?? 0) > 4}>
                <Press onPress={() => expanded.set(!expanded())} class="h-[22px] px-[4px] self-start">
                  <Text class="text-[9.5px] font-mono text-muted-2">
                    {expanded() ? "收起" : `展开全部 ${context()?.picked.length ?? 0} 条`}
                  </Text>
                </Press>
              </If>
              <If when={(context()?.missing ?? 0) > 0}>
                <Text class="text-[9.5px] text-warn">
                  有 {context()?.missing} 条来源消息已不在原分支中。
                </Text>
              </If>
            </If>
          </View>

          <Hairline />

          <View class="flex-col gap-[6px]">
            <Text class="text-[9.5px] font-mono text-muted-2">运行</Text>
            <If
              when={run()}
              else={<Text class="text-[10px] text-muted-2">这段对话当前没有进行中的运行。</Text>}
            >
              <View class="flex-row items-center gap-[6px]">
                <Dot tone="run" />
                <Text class="text-[10.5px] text-ink flex-1" style={{ numberOfLines: 1 }}>
                  {run()?.agentName ?? ""}
                </Text>
                <Text class="text-[9px] font-mono text-muted-2">
                  {run()?.status === "cancelling" ? "正在取消" : "进行中"}
                </Text>
              </View>
              <KeyValue k="run" v={shortId(run()?.id ?? "")} />
              <Press
                onPress={() => store.cancelRun()}
                class="h-[24px] px-[8px] self-start border border-rule-soft"
              >
                <Text class="text-[10px] text-ink">取消这次回复</Text>
              </Press>
            </If>
          </View>

          <Hairline />

          <View class="flex-col gap-[6px]">
            <Text class="text-[9.5px] font-mono text-muted-2">本机证据</Text>
            <Text class="text-[9.5px] text-muted-2 leading-[1.6]">
              运行事件只在本机显示；完成的回复由 fovead 写回分支。这里没有伪造的 diff 或测试结果。
            </Text>
            <If
              when={notes().length > 0}
              else={<Text class="text-[10px] text-muted-2">没有失败或取消记录。</Text>}
            >
              <Each of={notes()} key={(note) => note.id}>
                {(note) => (
                  <View class="flex-row items-start gap-[6px]">
                    <Dot tone={note().kind === "cancelled" ? "idle" : "error"} class="mt-[3px]" />
                    <Text
                      class={`text-[10px] leading-[1.5] flex-1 ${note().kind === "cancelled" ? "text-muted" : "text-danger"}`}
                    >
                      {note().message}
                    </Text>
                  </View>
                )}
              </Each>
              <Press
                onPress={() => store.dismissNotes()}
                class="h-[22px] px-[4px] self-start"
              >
                <Text class="text-[9.5px] font-mono text-muted-2">清除本机记录</Text>
              </Press>
            </If>
          </View>

          <Hairline />

          <View class="flex-col gap-[4px]">
            <Text class="text-[9.5px] font-mono text-muted-2">连接</Text>
            <Text class="text-[10px] text-muted" style={{ numberOfLines: 2 }}>
              {store.connection() === "online"
                ? `在线 · ${store.endpoint()}`
                : store.connection() === "connecting"
                  ? "正在连接 fovead…"
                  : "离线 · 输入只进入本机暂存"}
            </Text>
            <Text class="text-[9px] text-muted-2 leading-[1.5]">
              令牌只存在内存，不写入磁盘。离线时不会冒充任何回复。
            </Text>
          </View>
        </View>
      </Scroll>
    </View>
  );
}

function KeyValue(props: { k: string; v: string }) {
  return (
    <View class="flex-row items-start gap-[6px]">
      <Text class="text-[9.5px] font-mono text-muted-2 w-[44px]">{props.k}</Text>
      <Text class="text-[10px] text-muted flex-1" style={{ numberOfLines: 2 }}>
        {props.v}
      </Text>
    </View>
  );
}
