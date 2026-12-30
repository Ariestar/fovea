import { effect, Scroll, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { t } from "nsh/i18n";
import { Checkbox, Input, Tab, Tabs } from "nsh/base";
import { PageDialog } from "./PageDialog";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { enterMotion, transitionStyle } from "./motion";
import {
  dialogActionClass,
  fieldClass,
  Labeled,
} from "./dialogParts";
import { restoreParkedThought } from "./stash";
import type { StashItem } from "../model";
import type { FoveaStore } from "../store";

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
    <PageDialog
      open={props.open}
      onOpenChange={(event) => close(event.open)}
      title={t("dialog.connect.title")}
      leading={<Dot tone={store.connection() === "online" ? "ok" : "idle"} />}
      class="max-w-[620px]"
    >
      <Labeled label={t("dialog.connect.address")}>
        <Input
          testID="connect-url"
          accessibilityLabel={t("dialog.connect.address")}
          value={url()}
          onChange={(event) => url.set(event.value)}
          placeholder="ws://127.0.0.1:47831/ws"
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          class={fieldClass}
        />
      </Labeled>

      <Labeled label={t("dialog.connect.token")}>
        <Input
          testID="connect-token"
          accessibilityLabel={t("dialog.connect.token")}
          value={token()}
          onChange={(event) => token.set(event.value)}
          placeholder={t("dialog.connect.tokenPlaceholder")}
          masked
          autoCapitalize="none"
          autoCorrect={false}
          onSubmit={() => {
            void connect();
          }}
          class={fieldClass}
        />
      </Labeled>

      <If when={store.connectionError()}>
        <Text accessibilityLiveRegion="assertive" class="text-(--size-label) text-danger leading-[1.6]">
          {store.connectionError() ?? ""}
        </Text>
      </If>
      <If when={store.localDaemon().state === "failed" && store.localDaemon().detail}>
        <Text accessibilityLiveRegion="assertive" class="text-(--size-caption) text-danger leading-[1.55]">
          {t("dialog.connect.localFailed", { detail: store.localDaemon().detail ?? "" })}
        </Text>
      </If>

      <If when={store.connection() === "online"}>
        <Text class="text-(--size-caption) text-muted-foreground">{t("dialog.connect.connected", { endpoint: store.endpoint() })}</Text>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <If when={store.connection() === "online"}>
          <Press
            onPress={() => {
              store.disconnect();
              props.onOpenChange(false);
            }}
            label={t("dialog.connect.disconnect")}
            class={`${dialogActionClass} border border-rule-soft`}
          >
            <Text class="text-(--size-label) text-muted-foreground">{t("dialog.connect.disconnect")}</Text>
          </Press>
        </If>
        <View class="flex-1" />
        <Press onPress={() => close(false)} label={t("common.cancel")} class={dialogActionClass}>
          <Text class="text-(--size-label) text-muted-foreground">{t("common.cancel")}</Text>
        </Press>
        <Press
          onPress={() => {
            void connect();
          }}
          disabled={busy()}
          testID="connect-submit"
          label={t("dialog.connect.connect")}
          class="h-[30px] px-[14px] bg-ink"
        >
          <Text class="text-(--size-label) text-background font-medium">
            {busy() ? t("dialog.connect.connecting") : t("dialog.connect.connect")}
          </Text>
        </Press>
      </View>
    </PageDialog>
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
    <PageDialog
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) creating.set(false);
        props.onOpenChange(event.open);
      }}
      title="Home"
      leading={<Glyph mark="⌂" />}
      class="max-w-[620px]"
    >
      <Each of={store.homes()} key={(home) => home.id}>
        {(home) => (
          <Press
            onPress={() => {
              void store.selectHome(home().id);
              props.onOpenChange(false);
            }}
            label={`切换到 Home：${home().name}`}
            class={`min-h-[38px] px-[9px] justify-start ${store.homeId() === home().id ? "bg-surface" : ""}`}
          >
            <Dot tone={store.homeId() === home().id ? "ok" : "idle"} />
            <Text class="ml-[8px] text-(--size-label) text-ink flex-1" style={{ numberOfLines: 1 }}>
              {home().name}
            </Text>
            <If when={home().isDefault}>
              <Badge text={t("dialog.home.default")} />
            </If>
          </Press>
        )}
      </Each>

      <View class="h-px bg-rule-soft" />

      <If
        when={creating()}
        else={
          <Press
            testID="home-create-toggle"
            onPress={() => creating.set(true)}
            disabled={!online()}
            label={t("dialog.home.new")}
            class="h-[30px] px-[8px] justify-start border border-rule-soft"
          >
            <Text class="text-(--size-label) text-muted-foreground">{`＋ ${t("dialog.home.new")}`}</Text>
          </Press>
        }
      >
        <View class="flex-row items-center gap-[6px]">
          <Input
            testID="home-name"
            accessibilityLabel={t("a11y.homeName")}
            value={name()}
            onChange={(event) => name.set(event.value)}
            placeholder={t("dialog.home.name")}
            autoFocus
            onSubmit={() => {
              void create();
            }}
            class={`${fieldClass} flex-1`}
          />
          <Press
            testID="home-create-submit"
            onPress={() => {
              void create();
            }}
            label={t("dialog.home.new")}
            class="h-[34px] px-[11px] bg-ink"
          >
            <Text class="text-(--size-label) text-background">{t("common.create")}</Text>
          </Press>
          <Press onPress={() => creating.set(false)} label={t("common.cancel")} class="h-[34px] px-[6px]">
            <Glyph mark="×" />
          </Press>
        </View>
      </If>
    </PageDialog>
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
  const title = signal(seedId ? seeded() || t("dialog.branch.newDefault") : t("dialog.branch.untitled"));
  const mode = signal<"blank" | "fork">(seedId ? "fork" : "blank");
  const chosen = signal<string[]>(seedId ? [seedId] : []);
  const online = () => store.connection() === "online";

  const toggle = (id: string) => {
    chosen.update((ids) => (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]));
  };

  const create = async () => {
    const conversation = current();
    const fork = mode() === "fork" && conversation !== null;
    const created = await store.createConversation({
      title: title(),
      parentId: fork ? conversation.id : null,
      messageIds: fork ? chosen() : [],
    });
    if (created) props.onOpenChange(false);
  };

  return (
    <PageDialog
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      title={t("dialog.branch.title")}
      leading={<Glyph mark="⑂" />}
      class="max-w-[640px]"
    >
      <Labeled label={t("dialog.branch.name")}>
        <Input
          testID="branch-title"
          accessibilityLabel={t("a11y.branchName")}
          value={title()}
          onChange={(event) => title.set(event.value)}
          placeholder={t("dialog.branch.namePlaceholder")}
          autoFocus
          onSubmit={() => {
            void create();
          }}
          class={fieldClass}
        />
      </Labeled>

      <Tabs class="flex-row gap-[6px]" accessibilityLabel={t("a11y.branchMode")}>
        <Tab
          selected={mode() === "blank"}
          onPress={() => mode.set("blank")}
          testID="branch-mode-blank"
          class="h-[30px] px-[10px] flex-1 items-center justify-center rounded-(--radius-control) border border-rule-soft selected:border-ink selected:bg-surface disabled:opacity-40"
        >
          <Text class="text-(--size-label) text-ink">{t("dialog.branch.blank")}</Text>
        </Tab>
        <Tab
          selected={mode() === "fork"}
          disabled={!current()}
          onPress={() => mode.set("fork")}
          testID="branch-mode-fork"
          class="h-[30px] px-[10px] flex-1 items-center justify-center rounded-(--radius-control) border border-rule-soft selected:border-ink selected:bg-surface disabled:opacity-40"
        >
          <Text class="text-(--size-label) text-ink">{t("dialog.branch.fork")}</Text>
        </Tab>
      </Tabs>

      <If when={mode() === "fork"}>
        <View class="flex-col gap-[6px]">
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
                    {message().role === "user" ? `${t("common.you")}：` : `${t("common.agent")}：`}
                    {message().text}
                  </Text>
                </Checkbox>
              )}
            </Each>
          </View>
          <If when={chosen().length > 0}>
            <Text class="text-(--size-caption) font-mono text-subtle">{t("dialog.branch.selected", { count: chosen().length })}</Text>
          </If>
        </View>
      </If>

      <View class="flex-row items-center gap-[6px] pt-[2px]">
        <View class="flex-1" />
        <Press onPress={() => props.onOpenChange(false)} label={t("common.cancel")} class={dialogActionClass}>
          <Text class="text-(--size-label) text-muted-foreground">{t("common.cancel")}</Text>
        </Press>
        <Press
          onPress={() => {
            void create();
          }}
          disabled={!online() || !title().trim() || (mode() === "fork" && !current())}
          testID="branch-create"
          label={t("common.create")}
          class="h-[30px] px-[13px] bg-ink"
        >
          <Text class="text-(--size-label) text-background font-medium">{t("common.create")}</Text>
        </Press>
      </View>
    </PageDialog>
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
    store.showNotice(t("notice.sentToComposer"));
  };

  return (
    <PageDialog
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      accessibilityLabel="Contemplate"
      title={t("dialog.think.title")}
      leading={<Glyph mark="✳" />}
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
            class="h-[28px] px-[8px]"
          >
            <Text class="text-(--size-caption) font-mono text-subtle">
              {confirming() ? t("dialog.think.confirmClear") : t("dialog.think.clear")}
            </Text>
          </Press>
        </If>
      }
      class="max-w-[680px]"
    >
      <View class="flex-col gap-[10px] py-[4px]">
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

      <View class="rounded-(--radius-control) border border-rule-soft bg-background px-[9px] py-[7px] gap-[6px]">
        <Input
          testID="think-input"
          autoFocus
          accessibilityLabel={t("a11y.contemplateContent")}
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => add(event.text)}
          placeholder={t("dialog.think.placeholder")}
          multiline
          submitBehavior="submit"
          class="w-full min-h-[34px] max-h-[120px] text-(--size-body) text-ink"
          style={{ backgroundColor: "transparent" }}
          scrollbar={false}
        />
        <View class="flex-row items-center">
          <View class="flex-1" />
          <Press onPress={() => add()} label={t("dialog.think.note")} class="h-[24px] px-[10px] bg-ink">
            <Text class="text-(--size-label) text-background">{t("dialog.think.note")}</Text>
          </Press>
        </View>
      </View>
    </PageDialog>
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
          <Text class="text-(--size-caption) font-mono text-subtle">{t("dialog.think.park")}</Text>
        </Press>
        <Press onPress={props.onDraft} label={t("a11y.toComposer")} class="h-[20px] px-[3px]">
          <Text class="text-(--size-caption) font-mono text-subtle">{t("dialog.think.toDraft")}</Text>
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
    <PageDialog
      open={props.open}
      onOpenChange={(event) => close(event.open)}
      accessibilityLabel="Park a thought"
      title={t("dialog.stash.title")}
      leading={<Glyph mark="◫" />}
      class="max-w-[640px]"
    >
      <View class="rounded-(--radius-control) border border-rule-soft bg-background px-[9px] py-[7px] gap-[6px]">
        <Input
          testID="park-input"
          accessibilityLabel={t("a11y.parkContent")}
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
          <View class="flex-1" />
          <Press
            onPress={() => park()}
            disabled={!draft().trim()}
            testID="park-save"
            label="Park"
            class="h-[24px] px-[10px] bg-ink"
          >
            <Text class="text-(--size-label) text-background">{t("dialog.think.park")}</Text>
          </Press>
        </View>
      </View>
      <View class="flex-col gap-[6px] py-[2px]">
          <Each of={store.stash()} key={(item) => item.id}>
            {(item) => (
              <ParkedDialogItem
                item={item}
                onUse={() => {
                  restoreParkedThought(store, item());
                  close(false);
                }}
                onRemove={() => store.removeStash(item().id)}
              />
            )}
          </Each>
          <If when={store.stash().length === 0}>
            <Text class="text-(--size-caption) text-subtle py-[12px] text-center">
              {t("dialog.stash.empty")}
            </Text>
          </If>
      </View>
    </PageDialog>
  );
}

export function ReturnNoteDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const draft = signal("");
  const saving = signal(false);
  let wasOpen = false;
  effect(() => {
    const open = props.open;
    if (open === wasOpen) return;
    wasOpen = open;
    if (open) {
      draft.set(store.returnNote() ?? "");
      saving.set(false);
    }
  });
  const close = () => {
    if (!saving()) props.onOpenChange(false);
  };
  const save = (value?: string) => {
    const text = (value ?? draft()).trim();
    if (saving()) return;
    saving.set(true);
    store.setReturnNote(text);
    saving.set(false);
    store.showNotice(text ? t("dialog.returnNote.saved") : t("dialog.returnNote.cleared"));
    props.onOpenChange(false);
  };
  return (
    <PageDialog
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) close();
      }}
      accessibilityLabel={t("conversation.returnNote")}
      title={t("dialog.returnNote.title")}
      leading={<Glyph mark="◷" />}
      class="max-w-[640px]"
    >
      <View class="flex-col gap-[8px]">
        <Input
          testID="return-note-input"
          accessibilityLabel={t("a11y.returnNoteInput")}
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => save(event.text)}
          placeholder={t("dialog.returnNote.placeholder")}
          multiline
          submitBehavior="submit"
          autoFocus
          class="w-full min-h-[64px] max-h-[140px] px-[9px] py-[8px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-body) text-ink placeholder:text-subtle"
          scrollbar={false}
        />
        <View class="flex-row items-center gap-[8px]">
          <View class="flex-1" />
          <Press
            testID="return-note-clear-draft"
            onPress={() => draft.set("")}
            disabled={!draft().trim()}
            label={t("a11y.clearDraft")}
            class="h-[26px] px-[8px]"
          >
            <Text class="text-(--size-caption) text-muted-foreground">{t("common.clear")}</Text>
          </Press>
          <Press
            testID="return-note-save"
            onPress={() => save()}
            label={t("a11y.saveReturnNote")}
            class={`${dialogActionClass} bg-ink`}
          >
            <Text class="text-(--size-label) text-background font-medium">{t("common.save")}</Text>
          </Press>
        </View>
      </View>
    </PageDialog>
  );
}

export function ResetSessionDialog(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const busy = signal(false);
  const target = () => {
    const conversation = store.conversation();
    if (!conversation) return null;
    return {
      conversationId: conversation.id,
      agentId: conversation.agentId ?? store.agent()?.id ?? null,
    };
  };
  const running = () => {
    const conversation = store.conversation();
    return conversation ? Boolean(store.runFor(conversation.id)) : false;
  };
  const close = () => {
    if (!busy()) props.onOpenChange(false);
  };
  const reset = async () => {
    const scope = target();
    if (!scope?.agentId || busy() || running()) return;
    busy.set(true);
    const ok = await store.resetAgentSession(scope.conversationId, scope.agentId);
    busy.set(false);
    if (ok) {
      store.showNotice(t("dialog.reset.done"));
      props.onOpenChange(false);
    }
  };
  return (
    <PageDialog
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) close();
      }}
      title={t("dialog.reset.title")}
      leading={<Glyph mark="↻" />}
      class="max-w-[600px]"
    >
      <View class="flex-col gap-[10px]">
        <If when={running()}>
          <Text class="text-(--size-caption) text-warn">
            {t("dialog.reset.running")}
          </Text>
        </If>
        <View class="flex-row items-center gap-[8px]">
          <View class="flex-1" />
          <Press
            testID="reset-session-cancel"
            onPress={close}
            disabled={busy()}
            label={t("a11y.cancelReset")}
            class="h-[28px] px-[10px] border border-rule-soft rounded-(--radius-control)"
          >
            <Text class="text-(--size-label) text-muted-foreground">{t("common.cancel")}</Text>
          </Press>
          <Press
            testID="reset-session-confirm"
            onPress={() => void reset()}
            disabled={busy() || !target()?.agentId || running()}
            label={t("a11y.confirmReset")}
            class={`${dialogActionClass} bg-ink`}
          >
            <Text class="text-(--size-label) text-background font-medium">
              {busy() ? t("dialog.reset.confirming") : t("dialog.reset.confirm")}
            </Text>
          </Press>
        </View>
      </View>
    </PageDialog>
  );
}

export function RenameDialog(props: {
  store: FoveaStore;
  /** Conversation being renamed, or null when the dialog is closed. */
  target: string | null;
  onClose: () => void;
}) {
  const store = props.store;
  const draft = signal("");
  const saving = signal(false);
  let initializedTarget: string | null = null;
  effect(() => {
    const id = props.target;
    if (id === initializedTarget) return;
    initializedTarget = id;
    if (!id) return;
    const conversation = store.conversations().find((item) => item.id === id);
    draft.set(conversation?.title ?? "");
    saving.set(false);
  });
  const close = () => {
    if (!saving()) props.onClose();
  };
  const save = async (value?: string) => {
    const id = props.target;
    const title = (value ?? draft()).trim();
    if (!id || !title || saving()) return;
    saving.set(true);
    const ok = await store.renameConversation(id, title);
    saving.set(false);
    if (ok) {
      store.showNotice(t("dialog.rename.done"));
      props.onClose();
    }
  };
  return (
    <PageDialog
      open={props.target !== null}
      onOpenChange={(event) => {
        if (!event.open) close();
      }}
      title={t("dialog.rename.title")}
      leading={<Glyph mark="⑂" />}
      class="max-w-[600px]"
    >
      <View class="flex-col gap-[8px]">
        <Input
          testID="rename-branch-input"
          accessibilityLabel={t("a11y.branchTitle")}
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => void save(event.text)}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          class={fieldClass}
        />
        <View class="flex-row items-center gap-[8px]">
          <View class="flex-1" />
          <Press
            testID="rename-branch-save"
            onPress={() => void save()}
            disabled={!draft().trim() || saving()}
            label={t("a11y.saveBranchTitle")}
            class={`${dialogActionClass} bg-ink`}
          >
            <Text class="text-(--size-label) text-background font-medium">
              {saving() ? t("common.saving") : t("common.save")}
            </Text>
          </Press>
        </View>
      </View>
    </PageDialog>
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
        <Press onPress={props.onUse} label={t("a11y.toComposer")} class="h-[22px] px-[5px]">
          <Text class="text-(--size-caption) text-muted-foreground">{t("dialog.think.toDraft")}</Text>
        </Press>
        <Press onPress={props.onRemove} label={t("common.delete")} class="h-[22px] px-[4px]">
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
