import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { PageDialog } from "./PageDialog";
import { Badge, Glyph, Press } from "./atoms";
import { enterMotion, transitionStyle } from "./motion";
import { fieldClass, Labeled } from "./dialogParts";
import { restoreParkedThought } from "./stash";
import { SectionGroup } from "./system";
import { formatClock, parseReturnTime } from "../model";
import type { StashItem } from "../model";
import type { FoveaStore } from "../store";
import { Input, Textarea } from "nsh-ui";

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
      class="max-w-[620px]"
    >
      <View class="flex-col gap-4 rounded-(--radius-panel) border border-rule-soft bg-card p-4">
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
          <View class="flex-row items-start gap-2 rounded-(--radius-control) bg-danger-bg px-3 py-2">
            <Glyph mark="bell" class="text-danger" />
            <Text accessibilityLiveRegion="assertive" class="flex-1 text-(--size-caption) leading-relaxed text-danger">
              {store.connectionError() ?? ""}
            </Text>
          </View>
        </If>
        <If when={store.localDaemon().state === "failed" && store.localDaemon().detail}>
          <Text accessibilityLiveRegion="assertive" class="text-(--size-caption) leading-relaxed text-danger">
            {t("dialog.connect.localFailed", { detail: store.localDaemon().detail ?? "" })}
          </Text>
        </If>

        <If when={store.connection() === "online"}>
          <Text class="text-(--size-caption) text-subtle">{t("dialog.connect.connected", { endpoint: store.endpoint() })}</Text>
        </If>
      </View>

      <View class="flex-row items-center gap-2">
        <If when={store.connection() === "online"}>
          <Press
            onPress={() => {
              store.disconnect();
              props.onOpenChange(false);
            }}
            label={t("dialog.connect.disconnect")}
            variant="outline"
          >
            <Text class="text-(--size-label) text-ink">{t("dialog.connect.disconnect")}</Text>
          </Press>
        </If>
        <View class="flex-1" />
        <Press onPress={() => close(false)} label={t("common.cancel")} variant="ghost">
          <Text class="text-(--size-label) text-muted-foreground">{t("common.cancel")}</Text>
        </Press>
        <Press variant="primary"
          onPress={() => {
            void connect();
          }}
          disabled={busy()}
          testID="connect-submit"
          label={t("dialog.connect.connect")}
        >
          <Text class="text-(--size-label) font-medium">
            {busy() ? t("dialog.connect.connecting") : t("dialog.connect.connect")}
          </Text>
        </Press>
      </View>
    </PageDialog>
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
      accessibilityLabel={t("dialog.stash.title")}
      title={t("dialog.stash.title")}
      leading={<Glyph mark="bookmark" />}
      class="max-w-[640px]"
    >
      <View class="gap-3 rounded-(--radius-panel) border border-rule-soft bg-card p-3">
        <Textarea
          testID="park-input"
          accessibilityLabel={t("a11y.parkContent")}
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => park(event.value)}
          placeholder={t("dialog.stash.placeholder")}
          submitBehavior="submit"
          autoFocus
          variant="unstyled"
          class="w-full min-h-10 max-h-28 bg-transparent text-(--size-body) text-ink"
        />
        <View class="flex-row items-center gap-2">
          <View class="flex-1" />
          <Press variant="primary"
            onPress={() => park()}
            disabled={!draft().trim()}
            testID="park-save"
            label={t("dialog.think.park")}
            size="sm"
          >
            <Text class="text-(--size-label) font-medium">{t("dialog.think.park")}</Text>
          </Press>
        </View>
      </View>
      <View class="flex-col gap-2">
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
            <Text class="text-(--size-caption) text-subtle py-3 text-center">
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
  const returnTime = signal("");
  const preset = signal<number | null>(null);
  const saving = signal(false);
  const error = signal<string | null>(null);
  let wasOpen = false;
  effect(() => {
    const open = props.open;
    if (open === wasOpen) return;
    wasOpen = open;
    if (open) {
      draft.set(store.returnNote() ?? "");
      const horizon = store.horizon();
      preset.set(null);
      returnTime.set(horizon ? formatClock(horizon.returnAt) : "");
      error.set(null);
      saving.set(false);
    }
  });
  const close = () => {
    if (!saving()) props.onOpenChange(false);
  };
  const resolveTime = () => {
    const value = returnTime().trim();
    const selected = preset();
    if (selected !== null) return new Date(selected).toISOString();
    const current = store.horizon();
    return current && value === formatClock(current.returnAt) ? current.returnAt : parseReturnTime(value);
  };
  const preview = () => {
    const time = resolveTime();
    if (!time) return t("dialog.returnNote.returnAtHint");
    const end = Date.parse(time);
    const current = store.horizon();
    if (end <= Date.now()) return t("attention.horizon.returned", { time: formatClock(time) });
    const reserve = current?.returnAt === time ? current.reserveSeconds : Math.min(180, Math.floor((end - Date.now()) / 10000));
    return t("dialog.returnNote.preview", {
      day: new Date(end).toDateString() === new Date().toDateString() ? t("dialog.returnNote.today") : t("dialog.returnNote.tomorrow"),
      time: formatClock(time), wrap: formatClock(end - reserve * 1000),
    });
  };
  const save = async (value?: string) => {
    const text = (value ?? draft()).trim();
    if (saving()) return;
    const current = store.horizon();
    const returnAt = resolveTime();
    if (returnTime().trim() && !returnAt) {
      error.set(t("dialog.returnNote.invalidTime"));
      return;
    }
    const key = store.key();
    saving.set(true);
    error.set(null);
    let ok = true;
    if (returnAt && (returnAt !== current?.returnAt || current.intent !== (text || null))) {
      ok = await store.setHorizon(returnAt, current?.returnAt === returnAt ? current.reserveSeconds : undefined, text || null);
    } else if (!returnAt && current) ok = await store.clearHorizon();
    saving.set(false);
    if (!ok || key !== store.key()) {
      error.set(t("dialog.returnNote.horizonFailed"));
      return;
    }
    store.setReturnNote(text);
    store.showNotice(
      text || returnAt ? t("dialog.returnNote.saved") : t("dialog.returnNote.cleared"),
    );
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
      <View class="flex-col gap-2">
        <Textarea
          testID="return-note-input"
          accessibilityLabel={t("a11y.returnNoteInput")}
          value={draft()}
          onChange={(event) => draft.set(event.value)}
          onSubmit={(event) => void save(event.value)}
          placeholder={t("dialog.returnNote.placeholder")}
          submitBehavior="submit"
          autoFocus
          class="w-full min-h-16 max-h-36"
        />
        <Labeled label={t("dialog.returnNote.returnAt")}>
          <Input
            testID="return-note-return-at"
            accessibilityLabel={t("dialog.returnNote.returnAt")}
            value={returnTime()}
            onChange={(event) => { error.set(null); preset.set(null); returnTime.set(event.value); }}
            onSubmit={() => void save()}
            placeholder={t("dialog.returnNote.returnAtPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
            class={fieldClass}
          />
        </Labeled>
        <View class="flex-row flex-wrap gap-1">
          <Each of={[15, 30, 60]} key={(minutes) => String(minutes)}>
            {(minutes) => (
              <Press testID={`return-after-${minutes()}`} size="sm" variant="ghost" disabled={saving()}
                label={t("dialog.returnNote.after", { minutes: minutes() })}
                onPress={() => {
                  error.set(null);
                  const time = Date.now() + minutes() * 60_000;
                  preset.set(time);
                  returnTime.set(formatClock(time));
                }}>
                <Text class="text-(--size-label) text-ink">{t("dialog.returnNote.after", { minutes: minutes() })}</Text>
              </Press>
            )}
          </Each>
        </View>
        <Text testID="return-time-preview" class="text-(--size-caption) text-subtle">
          {preview()}
        </Text>
        <If when={error()}>
          <Text testID="return-note-error" class="text-(--size-caption) text-warn">
            {error() ?? ""}
          </Text>
        </If>
        <View class="flex-row items-center gap-2">
          <View class="flex-1" />
          <Press
            testID="return-note-clear-draft"
            onPress={() => draft.set("")}
            disabled={!draft().trim()}
            label={t("a11y.clearDraft")}
            variant="ghost"
            size="sm"
          >
            <Text class="text-(--size-label) text-muted-foreground">{t("common.clear")}</Text>
          </Press>
          <Press variant="primary"
            testID="return-note-save"
            onPress={() => void save()}
            disabled={saving()}
            label={t("a11y.saveReturnNote")}
          >
            <Text class="text-(--size-label) font-medium">{t("common.save")}</Text>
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
      <View class="flex-col gap-2.5">
        <If when={running()}>
          <Text class="text-(--size-caption) text-warn">
            {t("dialog.reset.running")}
          </Text>
        </If>
        <View class="flex-row items-center gap-2">
          <View class="flex-1" />
          <Press
            testID="reset-session-cancel"
            onPress={close}
            disabled={busy()}
            label={t("a11y.cancelReset")}
            variant="outline"
          >
            <Text class="text-(--size-label) text-ink">{t("common.cancel")}</Text>
          </Press>
          <Press
            testID="reset-session-confirm"
            onPress={() => void reset()}
            disabled={busy() || !target()?.agentId || running()}
            label={t("a11y.confirmReset")}
            variant="danger"
          >
            <Text class="text-(--size-label) font-medium">
              {busy() ? t("dialog.reset.confirming") : t("dialog.reset.confirm")}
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
      class="gap-2 rounded-(--radius-panel) border border-rule-soft bg-card p-3"
      style={{ ...motion.style, ...transitionStyle("background-color, border-color", "normal") }}
    >
      <View selectable>
        <Text class="text-(--size-label) leading-[1.6] text-ink" style={{ numberOfLines: 6 }}>
          {props.item().text}
        </Text>
      </View>
      <View class="flex-row items-center gap-2">
        <Text class="text-(--size-caption) font-mono text-subtle flex-1">{props.item().source}</Text>
        <Press onPress={props.onUse} label={t("a11y.toComposer")} variant="outline" size="xs">
          <Text class="text-(--size-caption) text-ink">{t("dialog.think.toDraft")}</Text>
        </Press>
        <Press onPress={props.onRemove} label={t("common.delete")} variant="ghost" size="xs">
          <Glyph mark="trash" />
        </Press>
      </View>
    </View>
  );
}
