import { Scroll, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Checkbox, Dialog, Input, Tab, Tabs } from "nsh/base";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { enterMotion, transitionStyle } from "./motion";
import type { StashItem } from "../model";
import type { FoveaStore } from "../store";

const DIALOG =
  "w-[92%] m-auto shrink rounded-(--radius-panel) border border-rule bg-card p-[14px] gap-[10px]";
const FIELD =
  "h-[34px] px-[9px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-label) text-ink";
const ACTION = "h-[30px] px-[10px]";

function Labeled(props: { label: string; children: JSX.Element }) {
  return (
    <View class="flex-col gap-[4px]">
      <Text class="text-(--size-caption) font-mono text-subtle">{props.label}</Text>
      {props.children}
    </View>
  );
}

function DialogHeader(props: {
  leading: JSX.Element;
  title: string;
  subtitle?: string;
  trailing?: JSX.Element;
  onClose: () => void;
}) {
  return (
    <View class="flex-row items-center gap-[7px]">
      {props.leading}
      <Text class="text-(--size-title) font-semibold text-ink" style={{ numberOfLines: 1 }}>
        {props.title}
      </Text>
      {props.subtitle ? (
        <Text class="text-(--size-caption) font-mono text-subtle flex-1" style={{ numberOfLines: 1 }}>
          {props.subtitle}
        </Text>
      ) : (
        <View class="flex-1" />
      )}
      {props.trailing}
      <Press onPress={props.onClose} label="关闭" class="w-[24px] h-[24px]">
        <Glyph mark="×" />
      </Press>
    </View>
  );
}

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
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open={props.open}
      onOpenChange={(event) => close(event.open)}
      accessibilityLabel="连接工作环境"
      accessibilityDescription="令牌只保存在本次会话内存，不写入磁盘。"
      class={`${DIALOG} max-w-[460px]`}
      backdropClass="bg-scrim/30"
    >
      <DialogHeader
        leading={<Dot tone={store.connection() === "online" ? "ok" : "idle"} />}
        title="连接工作环境"
        onClose={() => close(false)}
      />

      <Text class="text-(--size-caption) text-muted-foreground leading-[1.6]">
        令牌只保存在本次会话内存，不写入磁盘。
      </Text>

      <Labeled label="地址">
        <Input
          testID="connect-url"
          value={url()}
          onChange={(event) => url.set(event.value)}
          placeholder="ws://127.0.0.1:47831/ws"
          autoCapitalize="none"
          autoCorrect={false}
          class={FIELD}
        />
      </Labeled>

      <Labeled label="访问令牌">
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
      </Labeled>

      <If when={store.connectionError()}>
        <Text class="text-(--size-label) text-danger leading-[1.6]">{store.connectionError() ?? ""}</Text>
      </If>

      <If when={store.connection() === "online"}>
        <Text class="text-(--size-caption) text-muted-foreground">已连接到 {store.endpoint()}</Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <If when={store.connection() === "online"}>
          <Press
            onPress={() => {
              store.disconnect();
              props.onOpenChange(false);
            }}
            label="断开连接"
            class={`${ACTION} border border-rule-soft`}
          >
            <Text class="text-(--size-label) text-muted-foreground">断开</Text>
          </Press>
        </If>
        <View class="flex-1" />
        <Press onPress={() => close(false)} label="取消" class={ACTION}>
          <Text class="text-(--size-label) text-muted-foreground">取消</Text>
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
          <Text class="text-(--size-label) text-background font-medium">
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
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) creating.set(false);
        props.onOpenChange(event.open);
      }}
      accessibilityLabel="Home"
      accessibilityDescription="Home 相互隔离，切换不会删除内容。"
      class={`${DIALOG} max-w-[440px]`}
      backdropClass="bg-scrim/30"
    >
      <DialogHeader
        leading={<Glyph mark="⌂" />}
        title="Home"
        onClose={() => props.onOpenChange(false)}
      />

      <Text class="text-(--size-caption) text-muted-foreground">
        Home 相互隔离，切换不会删除内容。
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
            <Text class="ml-[8px] text-(--size-label) text-ink flex-1" style={{ numberOfLines: 1 }}>
              {home().name}
            </Text>
            <If when={home().isDefault}>
              <Badge text="默认" />
            </If>
          </Press>
        )}
      </Each>

      <If when={store.homes().length === 0}>
        <Text class="text-(--size-caption) text-subtle">连接工作环境后显示 Home。</Text>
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
            <Text class="text-(--size-label) text-muted-foreground">＋ 新建 Home</Text>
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
            <Text class="text-(--size-label) text-background">创建</Text>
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
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      accessibilityLabel="新建分支"
      class={`${DIALOG} max-w-[520px] max-h-[78%]`}
      backdropClass="bg-scrim/30"
    >
      <DialogHeader
        leading={<Glyph mark="⑂" />}
        title="新建分支"
        onClose={() => props.onOpenChange(false)}
      />

      <Labeled label="名字">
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
      </Labeled>

      <Tabs class="flex-row gap-[6px]" accessibilityLabel="分支方式">
        <Tab
          selected={mode() === "blank"}
          disabled={!current()}
          onPress={() => mode.set("blank")}
          testID="branch-mode-blank"
          class="h-[30px] px-[10px] flex-1 items-center justify-center rounded-(--radius-control) border border-rule-soft selected:border-ink selected:bg-surface disabled:opacity-40"
        >
          <Text class="text-(--size-label) text-ink">空白分支</Text>
        </Tab>
        <Tab
          selected={mode() === "fork"}
          disabled={!current()}
          onPress={() => mode.set("fork")}
          testID="branch-mode-fork"
          class="h-[30px] px-[10px] flex-1 items-center justify-center rounded-(--radius-control) border border-rule-soft selected:border-ink selected:bg-surface disabled:opacity-40"
        >
          <Text class="text-(--size-label) text-ink">从当前分叉</Text>
        </Tab>
      </Tabs>

      <If
        when={mode() === "blank"}
        else={
          <View class="flex-col gap-[6px]">
            <Text class="text-(--size-caption) text-muted-foreground">
              勾选要带走的原文，作为来源上下文。
            </Text>
            <Scroll class="max-h-[220px]" contentClass="gap-[3px]">
              <View class="flex-col gap-[3px]">
                <Each of={store.currentMessages()} key={(message) => message.id}>
                  {(message) => (
                    <Checkbox
                      checked={chosen().includes(message().id)}
                      onChange={() => toggle(message().id)}
                      class="min-h-[30px] px-[8px] flex-row items-center gap-[6px]"
                      indicatorClass="w-[14px] h-[14px] rounded-full border border-rule-soft items-center justify-center checked:border-ink checked:bg-ink"
                      indicator={
                        <Text class="text-(--size-caption) text-background">
                          {chosen().includes(message().id) ? "✓" : ""}
                        </Text>
                      }
                    >
                      <Text
                        class="text-(--size-label) text-muted-foreground flex-1"
                        style={{ numberOfLines: 2 }}
                      >
                        {message().role === "user" ? "你：" : "Agent："}
                        {message().text}
                      </Text>
                    </Checkbox>
                  )}
                </Each>
                <If when={store.currentMessages().length === 0}>
                  <Text class="text-(--size-caption) text-subtle py-[6px]">还没有消息。</Text>
                </If>
              </View>
            </Scroll>
            <If when={chosen().length > 0}>
              <Text class="text-(--size-caption) font-mono text-subtle">已选 {chosen().length} 条</Text>
            </If>
          </View>
        }
      >
        <Text class="text-(--size-caption) text-muted-foreground">
          不绑定仓库，也不复制历史。
        </Text>
      </If>

      <If when={!online()}>
        <Text class="text-(--size-caption) text-warn">连接工作环境后即可创建分支。</Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <View class="flex-1" />
        <Press onPress={() => props.onOpenChange(false)} class={ACTION}>
          <Text class="text-(--size-label) text-muted-foreground">取消</Text>
        </Press>
        <Press
          onPress={() => {
            void create();
          }}
          disabled={!online() || !title().trim()}
          testID="branch-create"
          class="h-[30px] px-[13px] bg-ink"
        >
          <Text class="text-(--size-label) text-background font-medium">创建</Text>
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
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      accessibilityLabel="Contemplate"
      accessibilityDescription="只在本机书写，不发送、不执行。"
      class={`${DIALOG} max-w-[760px] h-[72%]`}
      backdropClass="bg-scrim/40"
    >
      <DialogHeader
        leading={<Glyph mark="✳" />}
        title="Contemplate"
        subtitle="不发送 · 不执行 · 只在本机"
        trailing={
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
              label="Clear Contemplate"
              class="h-[22px] px-[5px]"
            >
              <Text class="text-(--size-caption) font-mono text-subtle">
                {confirming() ? "再按一次清空" : "清空"}
              </Text>
            </Press>
          </If>
        }
        onClose={() => props.onOpenChange(false)}
      />

      <Scroll class="flex-1" contentClass="py-[4px] gap-[10px]">
        <View class="flex-col gap-[10px]">
          <Each of={messages()} key={(message) => message.id}>
            {(message) => (
              <ContemplateNote
                message={message}
                onPark={() => store.addStash(message().text, "Contemplate")}
                onDraft={() => sendToDraft(message().text)}
              />
            )}
          </Each>
        </View>
      </Scroll>

      <View class="rounded-(--radius-control) border border-rule-soft bg-background px-[9px] py-[7px] gap-[6px]">
        <Input
          testID="think-input"
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => add(event.text)}
          placeholder="写下来…"
          multiline
          submitBehavior="submit"
          class="w-full min-h-[34px] max-h-[120px] text-(--size-body) text-ink"
          style={{ backgroundColor: "transparent" }}
          scrollbar={false}
        />
        <View class="flex-row items-center">
          <Text class="text-(--size-caption) font-mono text-subtle flex-1">
            Enter 记下 · Shift+Enter 换行
          </Text>
          <Press onPress={() => add()} label="记下" class="h-[24px] px-[10px] bg-ink">
            <Text class="text-(--size-label) text-background">记下</Text>
          </Press>
        </View>
      </View>
    </Dialog>
  );
}

function ContemplateNote(props: {
  message: () => { id: string; text: string };
  onPark: () => void;
  onDraft: () => void;
}) {
  const motion = enterMotion("rise", "fast");
  return (
    <View class="flex-col gap-[3px]" style={motion.style}>
      <View selectable>
        <Text class="text-(--size-body) leading-[1.7] text-ink">{props.message().text}</Text>
      </View>
      <View class="flex-row items-center gap-[8px]">
        <Press onPress={props.onPark} testID="think-park" label="Park" class="h-[20px] px-[3px]">
          <Text class="text-(--size-caption) font-mono text-subtle">Park</Text>
        </Press>
        <Press onPress={props.onDraft} label="放到输入框" class="h-[20px] px-[3px]">
          <Text class="text-(--size-caption) font-mono text-subtle">放到输入框</Text>
        </Press>
      </View>
    </View>
  );
}

export function StashDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const draft = signal("");

  const close = (open: boolean) => {
    if (!open) draft.set("");
    props.onOpenChange(open);
  };

  const park = (text?: string) => {
    const value = (text ?? draft()).trim();
    if (!value) return;
    store.addStash(value, "Parked");
    draft.set("");
    props.onOpenChange(false);
  };

  return (
    <Dialog
      animation="fade"
      style={transitionStyle("background-color, border-color", "normal")}
      open={props.open}
      onOpenChange={(event) => close(event.open)}
      accessibilityLabel="Park a thought"
      accessibilityDescription="Parked thoughts stay on this device."
      class={`${DIALOG} max-w-[560px] max-h-[78%]`}
      backdropClass="bg-scrim/30"
    >
      <DialogHeader
        leading={<Glyph mark="◫" />}
        title="Park a thought"
        onClose={() => close(false)}
      />
      <View class="rounded-(--radius-control) border border-rule-soft bg-background px-[9px] py-[7px] gap-[6px]">
        <Input
          testID="park-input"
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => park(event.text)}
          placeholder="Park it; stay in flow…"
          multiline
          submitBehavior="submit"
          autoFocus
          class="w-full min-h-[40px] max-h-[120px] text-(--size-body) text-ink"
          style={{ backgroundColor: "transparent" }}
          scrollbar={false}
        />
        <View class="flex-row items-center gap-[8px]">
          <Text class="text-(--size-caption) font-mono text-subtle flex-1">
            Enter park · Esc cancel
          </Text>
          <Press
            onPress={() => park()}
            disabled={!draft().trim()}
            testID="park-save"
            label="Park"
            class="h-[24px] px-[10px] bg-ink"
          >
            <Text class="text-(--size-label) text-background">Park</Text>
          </Press>
        </View>
      </View>
      <Scroll class="flex-1" contentClass="py-[2px]">
        <View class="flex-col gap-[6px]">
          <Each of={store.stash()} key={(item) => item.id}>
            {(item) => (
              <ParkedDialogItem
                item={item}
                onUse={() => {
                  const parked = item();
                  const key = store.draftKey();
                  const current = store.draft();
                  store.useStash(parked.id);
                  if (!store.key() && key) {
                    store.setDraft(key, current ? `${current}\n${parked.text}` : parked.text);
                  }
                  close(false);
                }}
                onRemove={() => store.removeStash(item().id)}
              />
            )}
          </Each>
          <If when={store.stash().length === 0}>
            <Text class="text-(--size-caption) text-subtle py-[12px] text-center">
              Nothing parked yet.
            </Text>
          </If>
        </View>
      </Scroll>
    </Dialog>
  );
}

function ParkedDialogItem(props: {
  item: () => StashItem;
  onUse: () => void;
  onRemove: () => void;
}) {
  const motion = enterMotion("fade", "instant");
  return (
    <View
      class="rounded-(--radius-control) border border-rule-soft bg-background px-[9px] py-[7px] gap-[5px]"
      style={{ ...motion.style, ...transitionStyle("background-color, border-color", "normal") }}
    >
      <View selectable>
        <Text class="text-(--size-label) leading-[1.6] text-ink" style={{ numberOfLines: 6 }}>
          {props.item().text}
        </Text>
      </View>
      <View class="flex-row items-center gap-[8px]">
        <Text class="text-(--size-caption) font-mono text-subtle flex-1">{props.item().source}</Text>
        <Press onPress={props.onUse} label="放到输入框" class="h-[22px] px-[5px]">
          <Text class="text-(--size-caption) text-muted-foreground">放到输入框</Text>
        </Press>
        <Press onPress={props.onRemove} label="删除" class="h-[22px] px-[4px]">
          <Text class="text-(--size-caption) text-subtle">×</Text>
        </Press>
      </View>
    </View>
  );
}

function short(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 36 ? `${line.slice(0, 35)}…` : line;
}
