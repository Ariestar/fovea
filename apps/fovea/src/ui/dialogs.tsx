import { signal, Text, View } from "nsh";
import { Dialog, Input } from "nsh/base";
import { Scroll } from "nsh";
import { Badge, Dot, Glyph, Press } from "./atoms";
import type { FoveaStore } from "../store";

const DIALOG = "w-[92%] rounded-[14px] border border-rule bg-card p-[14px] gap-[10px]";
const FIELD = "h-[34px] px-[9px] rounded-[8px] border border-rule-soft bg-background text-[12px] text-ink";

export function ConnectDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const url = signal(store.endpoint());
  const token = signal("");
  const busy = () => store.connection() === "connecting";

  const close = (open: boolean) => {
    if (!open) token.set("");
    props.onOpenChange(open);
  };

  const connect = async () => {
    const ok = await store.connect(url(), token());
    if (ok) {
      token.set("");
      props.onOpenChange(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => close(event.open)}
      class={`${DIALOG} max-w-[460px]`}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Dot tone={store.connection() === "online" ? "ok" : "idle"} />
        <Text class="text-[13px] font-semibold text-ink flex-1">连接 fovead</Text>
        <Press onPress={() => close(false)} label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <Text class="text-[10.5px] text-muted leading-[1.7]">
        直连本机受保护的 WebSocket。令牌只保存在本次会话内存，不会写入磁盘；断开后需要重新输入。
      </Text>

      <View class="flex-col gap-[4px]">
        <Text class="text-[9.5px] font-mono text-muted-2">地址</Text>
        <Input
          testID="connect-url"
          value={url()}
          onChange={(event) => url.set(event.value)}
          placeholder="ws://127.0.0.1:47831/ws"
          autoCapitalize="none"
          autoCorrect={false}
          class={FIELD}
        />
      </View>

      <View class="flex-col gap-[4px]">
        <Text class="text-[9.5px] font-mono text-muted-2">访问令牌</Text>
        <Input
          testID="connect-token"
          value={token()}
          onChange={(event) => token.set(event.value)}
          placeholder="仅本次会话"
          masked
          autoCapitalize="none"
          autoCorrect={false}
          onSubmit={() => {
            void connect();
          }}
          class={FIELD}
        />
      </View>

      <If when={store.connectionError()}>
        <Text class="text-[10.5px] text-danger leading-[1.6]">{store.connectionError() ?? ""}</Text>
      </If>

      <If when={store.connection() === "online"}>
        <Text class="text-[10px] text-muted leading-[1.6]">
          已连接到 {store.endpoint()}。离线记录仍在暂存里，可随时送回分支。
        </Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <If when={store.connection() === "online"}>
          <Press
            onPress={() => {
              store.disconnect();
              props.onOpenChange(false);
            }}
            label="断开连接"
            class="h-[30px] px-[10px] border border-rule-soft"
          >
            <Text class="text-[10.5px] text-muted">断开</Text>
          </Press>
        </If>
        <View class="flex-1" />
        <Press
          onPress={() => close(false)}
          label="取消"
          class="h-[30px] px-[10px]"
        >
          <Text class="text-[10.5px] text-muted">取消</Text>
        </Press>
        <Press
          onPress={() => {
            void connect();
          }}
          disabled={busy()}
          testID="connect-submit"
          label="连接"
          class="h-[30px] px-[14px] bg-ink"
        >
          <Text class="text-[11px] text-background font-medium">
            {busy() ? "连接中…" : "连接"}
          </Text>
        </Press>
      </View>
    </Dialog>
  );
}

export function HomeDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const creating = signal(false);
  const name = signal("");
  const online = () => store.connection() === "online";

  const create = async () => {
    const home = await store.createHome(name());
    if (home) {
      name.set("");
      creating.set(false);
      props.onOpenChange(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) creating.set(false);
        props.onOpenChange(event.open);
      }}
      class={`${DIALOG} max-w-[440px]`}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="⌂" />
        <Text class="text-[13px] font-semibold text-ink flex-1">Home</Text>
        <Press onPress={() => props.onOpenChange(false)} label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>
      <Text class="text-[10px] text-muted leading-[1.6]">
        Home 是隔离单元：分支、消息和 agent 都留在自己的 Home 里。切换不会删除任何东西。
      </Text>

      <Each of={store.homes()} key={(home) => home.id}>
        {(home) => (
          <Press
            onPress={() => {
              void store.selectHome(home().id);
              props.onOpenChange(false);
            }}
            class={`min-h-[38px] px-[9px] justify-start ${store.homeId() === home().id ? "bg-surface" : ""}`}
          >
            <Dot tone={store.homeId() === home().id ? "ok" : "idle"} />
            <Text class="ml-[8px] text-[11.5px] text-ink flex-1" style={{ numberOfLines: 1 }}>
              {home().name}
            </Text>
            <If when={home().isDefault}>
              <Badge text="默认" />
            </If>
          </Press>
        )}
      </Each>

      <If when={store.homes().length === 0}>
        <Text class="text-[10.5px] text-muted-2">连接后这里会列出所有 Home。</Text>
      </If>

      <View class="h-px bg-rule-soft" />

      <If
        when={creating()}
        else={
          <Press
            onPress={() => creating.set(true)}
            disabled={!online()}
            class="h-[30px] px-[8px] justify-start border border-rule-soft"
          >
            <Text class="text-[10.5px] text-muted">＋ 新建 Home</Text>
          </Press>
        }
      >
        <View class="flex-row items-center gap-[6px]">
          <Input
            testID="home-name"
            value={name()}
            onChange={(event) => name.set(event.value)}
            placeholder="Home 名称"
            autoFocus
            onSubmit={() => {
              void create();
            }}
            class={`${FIELD} flex-1`}
          />
          <Press
            onPress={() => {
              void create();
            }}
            label="创建 Home"
            class="h-[34px] px-[11px] bg-ink"
          >
            <Text class="text-[10.5px] text-background">创建</Text>
          </Press>
          <Press onPress={() => creating.set(false)} label="取消" class="h-[34px] px-[6px]">
            <Glyph mark="×" />
          </Press>
        </View>
      </If>
    </Dialog>
  );
}

export interface BranchSeed {
  messageId?: string;
}

export function BranchDialog(props: {
  store: FoveaStore;
  open: boolean;
  seed: BranchSeed | null;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const current = () => store.conversation();
  const seedId = props.seed?.messageId ?? "";
  const seeded = () => {
    const message = store.currentMessages().find((item) => item.id === seedId);
    return message ? short(message.text) : "";
  };
  const title = signal(seedId ? seeded() || "新分支" : "未命名分支");
  const mode = signal<"blank" | "fork">(seedId ? "fork" : "blank");
  const chosen = signal<string[]>(seedId ? [seedId] : []);
  const online = () => store.connection() === "online" && current() !== null;

  const toggle = (id: string) => {
    chosen.update((ids) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]));
  };

  const create = async () => {
    const conversation = current();
    const created = await store.createConversation({
      title: title(),
      parentId: mode() === "fork" ? conversation?.id ?? null : null,
      messageIds: mode() === "fork" ? chosen() : [],
    });
    if (created) props.onOpenChange(false);
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      class={`${DIALOG} max-w-[520px] max-h-[78%]`}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="⑂" />
        <Text class="text-[13px] font-semibold text-ink flex-1">新建分支</Text>
        <Press onPress={() => props.onOpenChange(false)} label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <View class="flex-col gap-[4px]">
        <Text class="text-[9.5px] font-mono text-muted-2">名字</Text>
        <Input
          testID="branch-title"
          value={title()}
          onChange={(event) => title.set(event.value)}
          placeholder="给这条思路一个名字"
          autoFocus
          onSubmit={() => {
            void create();
          }}
          class={FIELD}
        />
      </View>

      <View class="flex-row gap-[6px]">
        <Press
          onPress={() => mode.set("blank")}
          disabled={!current()}
          testID="branch-mode-blank"
          class={`h-[30px] px-[10px] flex-1 border ${mode() === "blank" ? "border-ink bg-surface" : "border-rule-soft"}`}
        >
          <Text class="text-[10.5px] text-ink">空白分支</Text>
        </Press>
        <Press
          onPress={() => mode.set("fork")}
          disabled={!current()}
          testID="branch-mode-fork"
          class={`h-[30px] px-[10px] flex-1 border ${mode() === "fork" ? "border-ink bg-surface" : "border-rule-soft"}`}
        >
          <Text class="text-[10.5px] text-ink">从当前分叉</Text>
        </Press>
      </View>

      <If
        when={mode() === "blank"}
        else={
          <View class="flex-col gap-[6px]">
            <Text class="text-[10px] text-muted leading-[1.6]">
              勾选要带走的原文；它们作为来源上下文保留，不复制整段历史。
            </Text>
            <Scroll class="max-h-[220px]" contentClass="gap-[3px]">
              <View class="flex-col gap-[3px]">
                <Each of={store.currentMessages()} key={(message) => message.id}>
                  {(message) => (
                    <Press
                      onPress={() => toggle(message().id)}
                      class={`min-h-[30px] px-[8px] justify-start ${chosen().includes(message().id) ? "bg-surface" : ""}`}
                    >
                      <Text class="text-[11px] text-muted-2 w-[16px]">
                        {chosen().includes(message().id) ? "✓" : "○"}
                      </Text>
                      <Text class="text-[10.5px] text-muted flex-1" style={{ numberOfLines: 2 }}>
                        {message().role === "user" ? "你：" : "Agent："}
                        {message().text}
                      </Text>
                    </Press>
                  )}
                </Each>
                <If when={store.currentMessages().length === 0}>
                  <Text class="text-[10px] text-muted-2 py-[6px]">
                    当前分支还没有消息；分叉只会记录来源。
                  </Text>
                </If>
              </View>
            </Scroll>
            <Text class="text-[9.5px] font-mono text-muted-2">已选 {chosen().length} 条</Text>
          </View>
        }
      >
        <Text class="text-[10px] text-muted leading-[1.6]">
          空白分支不绑定仓库，也不复制任何历史。写下第一句话即可开始。
        </Text>
      </If>

      <If when={!online()}>
        <Text class="text-[10px] text-warn">连接后才能把分支写到 fovead。</Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <View class="flex-1" />
        <Press onPress={() => props.onOpenChange(false)} class="h-[30px] px-[10px]">
          <Text class="text-[10.5px] text-muted">取消</Text>
        </Press>
        <Press
          onPress={() => {
            void create();
          }}
          disabled={!online() || !title().trim()}
          testID="branch-create"
          class="h-[30px] px-[13px] bg-ink"
        >
          <Text class="text-[11px] text-background font-medium">创建</Text>
        </Press>
      </View>
    </Dialog>
  );
}

export function ThinkDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const messages = signal<{ id: string; text: string }[]>([]);
  const draft = signal("");
  const confirming = signal(false);

  const add = (text?: string) => {
    const value = (text ?? draft()).trim();
    if (!value) return;
    messages.update((list) => [...list, { id: `think-${list.length}-${Date.now()}`, text: value }]);
    draft.set("");
  };

  const sendToDraft = (text: string) => {
    const key = store.draftKey();
    if (!key) return;
    const existing = store.drafts()[key] ?? "";
    store.setDraft(key, existing ? `${existing}\n${text}` : text);
    store.showNotice("已放到输入框，发送仍由你决定");
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      class={`${DIALOG} w-[92%] max-w-[760px] h-[72%]`}
      backdropClass="bg-black/40"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="✳" />
        <Text class="text-[13px] font-semibold text-ink">沉思</Text>
        <Text class="text-[9.5px] font-mono text-muted-2 flex-1">不发送 · 不执行 · 只在本机</Text>
        <If when={messages().length > 0}>
          <Press
            onPress={() => {
              if (confirming()) {
                messages.set([]);
                confirming.set(false);
              } else {
                confirming.set(true);
              }
            }}
            label="清空沉思"
            class="h-[22px] px-[5px]"
          >
            <Text class="text-[9.5px] font-mono text-muted-2">
              {confirming() ? "再按一次清空" : "清空"}
            </Text>
          </Press>
        </If>
        <Press onPress={() => props.onOpenChange(false)} label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>

      <Scroll class="flex-1" contentClass="py-[4px] gap-[10px]">
        <View class="flex-col gap-[10px]">
          <If
            when={messages().length === 0}
            else={
              <View class="flex-col gap-[10px]">
                <Each of={messages()} key={(message) => message.id}>
                  {(message) => (
                    <View class="flex-col gap-[3px]">
                      <View selectable>
                        <Text class="text-[12px] leading-[1.7] text-ink">{message().text}</Text>
                      </View>
                      <View class="flex-row items-center gap-[8px]">
                        <Press
                          onPress={() => store.addStash(message().text, "沉思")}
                          class="h-[20px] px-[3px]"
                        >
                          <Text class="text-[9px] font-mono text-muted-2">暂存</Text>
                        </Press>
                        <Press
                          onPress={() => sendToDraft(message().text)}
                          class="h-[20px] px-[3px]"
                        >
                          <Text class="text-[9px] font-mono text-muted-2">放到输入框</Text>
                        </Press>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            }
          >
            <Text class="text-[12px] text-muted-2 leading-[1.7] py-[18px]">
              把还没成形的东西写下来。这里不安排任务、不打扰任何人；只有你明确送去输入框时，它才可能被执行。
            </Text>
          </If>
        </View>
      </Scroll>

      <View class="rounded-[10px] border border-rule-soft bg-background px-[9px] py-[7px] gap-[6px]">
        <Input
          testID="think-input"
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => add(event.text)}
          placeholder="写下来…"
          multiline
          submitBehavior="submit"
          class="w-full min-h-[34px] max-h-[120px] text-[12px] text-ink"
          style={{ backgroundColor: "transparent" }}
          scrollbar={false}
        />
        <View class="flex-row items-center">
          <Text class="text-[9px] font-mono text-muted-2 flex-1">Enter 记下 · Shift+Enter 换行</Text>
          <Press onPress={() => add()} label="记下" class="h-[24px] px-[10px] bg-ink">
            <Text class="text-[10.5px] text-background">记下</Text>
          </Press>
        </View>
      </View>
    </Dialog>
  );
}

export function StashDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  return (
    <Dialog
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      class={`${DIALOG} max-w-[560px] max-h-[72%]`}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center gap-[7px]">
        <Glyph mark="◫" />
        <Text class="text-[13px] font-semibold text-ink flex-1">暂存</Text>
        <Press onPress={() => props.onOpenChange(false)} label="关闭" class="w-[24px] h-[24px]">
          <Glyph mark="×" />
        </Press>
      </View>
      <Text class="text-[10px] text-muted leading-[1.6]">
        暂存只在本机，不催办，也不会自动变成任务。连接后可放回输入框发送。
      </Text>
      <Scroll class="flex-1" contentClass="py-[2px]">
        <View class="flex-col gap-[6px]">
          <Each of={store.stash()} key={(item) => item.id}>
            {(item) => (
              <View class="rounded-[9px] border border-rule-soft bg-background px-[9px] py-[7px] gap-[5px]">
                <View selectable>
                  <Text class="text-[11.5px] leading-[1.6] text-ink" style={{ numberOfLines: 6 }}>
                    {item().text}
                  </Text>
                </View>
                <View class="flex-row items-center gap-[8px]">
                  <Text class="text-[8.5px] font-mono text-muted-2 flex-1">{item().source}</Text>
                  <Press
                    onPress={() => store.useStash(item().id)}
                    label="放到输入框"
                    class="h-[22px] px-[5px]"
                  >
                    <Text class="text-[9.5px] text-muted">放到输入框</Text>
                  </Press>
                  <Press
                    onPress={() => store.removeStash(item().id)}
                    label="删除暂存"
                    class="h-[22px] px-[4px]"
                  >
                    <Text class="text-[10px] text-muted-2">×</Text>
                  </Press>
                </View>
              </View>
            )}
          </Each>
          <If when={store.stash().length === 0}>
            <Text class="text-[11px] text-muted-2 py-[20px] text-center">
              还没有暂存。离线写下、或用输入框旁的「暂存」都可以放在这里。
            </Text>
          </If>
        </View>
      </Scroll>
    </Dialog>
  );
}

function short(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 36 ? `${line.slice(0, 35)}…` : line;
}
