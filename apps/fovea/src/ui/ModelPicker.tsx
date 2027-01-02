import { computed, List, Scroll, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Input, Popover } from "nsh-ui";
import { Chip, Glyph, hint, IconButton, Press } from "./atoms";
import { animateLayout, transitionStyle } from "./motion";
import type { FoveaStore } from "../store";
import type { ModelChoice } from "../protocol";

const concrete = (value?: string | null) => !!value && !/^(default|默认|默认模型)$/i.test(value.trim());
const part = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
type Entry = ModelChoice & { agentId: string; starred: boolean; fromStarredPage: boolean };

/** Both toolbar labels open this picker. Settings fixes the agent and edits the unsaved profile. */
export function ModelPicker(props: {
  store: FoveaStore;
  profile?: { id: () => string; value: () => string; set: (value: string) => void };
  onSettings?: () => void;
  onReset?: () => void;
}) {
  const store = props.store;
  const catalog = store.modelCatalog;
  const open = signal(false);
  const query = signal("");
  const busy = signal(false);
  const starredPage = signal(false);
  const pageAgentId = signal<string | null>(null);
  const compact = () => windowSize().width < 600;
  const owner = () => props.profile?.id() ?? store.selectedAgentId() ?? "";
  const pageAgent = () => props.profile ? owner() : (starredPage() ? owner() : (pageAgentId() ?? owner()));
  const config = () => store.agentModelConfig(pageAgent());
  const state = () => catalog.state(pageAgent());
  const active = () => props.profile ? props.profile.value() : store.effectiveModel();
  const label = () => {
    const value = active();
    if (!concrete(value)) return null;
    const name = store.agentModelConfig(owner())?.models.find((model) => model.value === value)?.name;
    return concrete(name) ? name : value;
  };
  const agentName = (agentId: string) => store.agents().find((agent) => agent.id === agentId)?.name ?? agentId;
  const isStarred = (agentId: string, value: string) =>
    catalog.favorites().some((star) => star.agentId === agentId && star.value === value);
  const rows = computed(() => {
    const term = query().trim().toLowerCase();
    const matches = (text: string) => !term || text.toLowerCase().includes(term);
    const items: Entry[] = [];
    if (starredPage() && !props.profile) {
      for (const star of catalog.favorites()) {
        if (!concrete(star.value) || !concrete(star.name)) continue;
        if (!matches(`${star.name} ${star.value} ${agentName(star.agentId)}`)) continue;
        if (items.some((item) => item.agentId === star.agentId && item.value === star.value)) continue;
        items.push({ ...star, starred: true, fromStarredPage: true });
      }
    } else {
      const agentId = pageAgent();
      for (const choice of config()?.models ?? []) {
        if (!concrete(choice.value) || !concrete(choice.name)) continue;
        if (!matches(`${choice.name} ${choice.value}`)) continue;
        items.push({ ...choice, agentId, starred: isStarred(agentId, choice.value), fromStarredPage: false });
      }
    }
    return { items };
  });
  const listHeight = () => Math.max(96, Math.min(
    rows().items.length * 44 + 12,
    compact() ? 202 : 284,
    windowSize().height - 260,
  ));
  const changeOpen = (next: boolean) => {
    open.set(next);
    query.set("");
    if (next) {
      starredPage.set(false);
      pageAgentId.set(owner());
      if (owner()) void catalog.load(owner());
    }
  };
  const refresh = async () => {
    if (busy()) return;
    busy.set(true);
    try {
      if (starredPage() && !props.profile) {
        const agents = [...new Set(catalog.favorites().map((star) => star.agentId))];
        await Promise.all(agents.map((id) => catalog.load(id, true)));
      } else if (pageAgent()) {
        await catalog.load(pageAgent(), true);
      }
    } finally { busy.set(false); }
  };
  const select = async (entry: Entry) => {
    if (busy()) return;
    busy.set(true);
    const key = store.draftKey();
    try {
      if (entry.fromStarredPage) await catalog.load(entry.agentId);
      if (!open() || key !== store.draftKey()) return;
      if (!store.agentModelConfig(entry.agentId)?.models.some((choice) => choice.value === entry.value)) {
        store.showNotice(catalog.state(entry.agentId)?.error ?? t("picker.unavailable"));
        return;
      }
      if (props.profile) props.profile.set(entry.value);
      else if (!await store.chooseModel(entry.agentId, entry.value)) return;
      changeOpen(false);
    } finally { busy.set(false); }
  };
  const showStarred = () => {
    starredPage.set(true);
    query.set("");
  };
  const modelRow = (entry: () => Entry) => {
    const selected = () => owner() === entry().agentId && active() === entry().value;
    const id = () => entry().fromStarredPage ? `${part(entry().agentId)}-${part(entry().value)}` : part(entry().value);
    return (
      <View class={`flex-row items-center min-h-9 rounded-(--radius-control) ${selected() ? "bg-selection" : "hover:bg-hover/60"}`}
        style={transitionStyle("background-color", "fast")}>
        <Press row testID={`model-option-${id()}`} selected={selected()} disabled={busy()}
          label={entry().name} tooltip={hint(entry().value)} onPress={() => void select(entry())}
          class="flex-1 min-w-0 justify-start gap-2 pl-2 pr-1 py-1.5">
          <View class="flex-1 min-w-0 gap-px">
            <Text class={`text-(--size-label) text-ink ${selected() ? "font-medium" : ""}`} style={{numberOfLines:1}}>{entry().name}</Text>
            <If when={entry().fromStarredPage && !props.profile}>
              <Text class="text-(--size-caption) text-subtle" style={{numberOfLines:1}}>{agentName(entry().agentId)}</Text>
            </If>
          </View>
          <If when={selected()}><Glyph mark="check" class="text-ink" /></If>
        </Press>
        <IconButton small mark={entry().starred ? "starred" : "star"} testID={`model-star-${id()}`}
          selected={entry().starred} label={t(entry().starred ? "picker.unstar" : "picker.star", {name:entry().name})}
          onPress={() => { animateLayout("fast"); catalog.toggle(entry().agentId, entry()); }} />
      </View>
    );
  };
  const railItem = (active: () => boolean, onPress: () => void, testID: string, mark: "starred" | "agent", name: string) => (
    <Press row testID={testID} label={name} selected={active()} disabled={busy()} onPress={onPress}
      class={`min-h-9 gap-2 px-2 justify-start rounded-(--radius-control) ${compact() ? "shrink-0" : "w-full"} ${active() ? "bg-selection" : ""}`}>
      <Glyph mark={mark} class={active() ? "text-primary" : "text-muted-foreground"} />
      <Text class="shrink min-w-0 text-(--size-label) text-ink" style={{numberOfLines:1}}>{name}</Text>
    </Press>
  );
  const status = () => {
    if (starredPage() && !props.profile) {
      if (rows().items.length > 0) return null;
      return query().trim() ? t("picker.noMatch") : t("picker.noStarred");
    }
    if (state()?.loading || state()?.error || rows().items.length === 0) {
      return state()?.error ?? (state()?.loading ? t("picker.loading") : query().trim() ? t("picker.noMatch") : t("picker.none"));
    }
    return null;
  };
  return (
    <Popover open={open()} onOpenChange={({open}) => changeOpen(open)} placement={props.profile ? "bottom" : "top"} align="start"
      class={`${props.profile || compact() ? "w-[340px]" : "w-[548px]"} max-w-full p-0`}
      trigger={
        <View class="flex-row items-center min-w-0 max-w-full rounded-(--radius-control) border border-rule-soft bg-card px-0.5">
          <If when={!props.profile}>
            <Chip testID="agent-chip" label={t("composer.chooseAgent")} expanded={open()} onPress={() => changeOpen(!open())} class="max-w-[154px]">
              <Glyph mark="agent" class="text-ink" />
              <Text class="shrink min-w-0 text-(--size-label) font-medium text-ink" style={{numberOfLines:1}}>{store.agent()?.name ?? t("composer.noAgent")}</Text>
            </Chip>
          </If>
          <If when={!props.profile && owner()}>
            <View class="w-px h-3.5 bg-rule-soft" />
          </If>
          <If when={owner()}>
            <Chip testID={props.profile ? "settings-model-picker" : "model-chip"} label={t("a11y.chooseModel")} expanded={open()} onPress={() => changeOpen(!open())} class="max-w-[190px]">
              <Text class="shrink min-w-0 text-(--size-label) text-muted-foreground" style={{numberOfLines:1}}>{label() || t("a11y.chooseModel")}</Text>
              <Glyph mark="▾" class="text-subtle" />
            </Chip>
          </If>
        </View>
      }>
      <View testID="model-picker" class="flex-col p-2 gap-2" style={{maxHeight: Math.max(180, Math.min(440, windowSize().height - 88))}}>
        <View class="flex-row items-center gap-1">
          <Input testID="model-search" size="sm" autoFocus accessibilityLabel={t("picker.search")} placeholder={t("picker.search")}
            class="flex-1 min-w-0" value={query()} onChange={(event) => query.set(event.value)}
            onSubmit={() => { const item = rows().items[0]; if (item) void select(item); }} />
          <IconButton small testID="model-refresh" mark="refresh" label={t("picker.refresh")} disabled={!pageAgent() || busy() || state()?.loading}
            onPress={() => void refresh()} />
        </View>
        <View class={`${compact() ? "flex-col" : "flex-row"} min-h-0 shrink gap-2`}>
          <If when={!props.profile}>
            <View class={compact() ? "gap-1" : "w-[170px] shrink-0 pr-2 gap-1 border-r border-rule-soft"}>
              <Text class="px-2 py-1 text-(--size-caption) font-medium text-subtle">{t("composer.chooseAgent")}</Text>
              <Scroll horizontal={compact()} class={compact() ? "h-9" : "max-h-[300px]"} contentClass={compact() ? "flex-row gap-1" : "gap-0.5"}>
                {railItem(() => starredPage(), showStarred, "picker-starred", "starred", t("picker.starred"))}
                <View class={compact() ? "w-px h-5 self-center bg-rule-soft mx-0.5" : "h-px bg-rule-soft my-0.5"} />
                <Each of={store.agents()} key={(agent) => agent.id}>{(agent) => (
                  railItem(
                    () => !starredPage() && pageAgentId() === agent().id,
                    () => {
                      const id = agent().id;
                      starredPage.set(false);
                      pageAgentId.set(id);
                      query.set("");
                      void catalog.load(id);
                    },
                    `agent-option-${agent().id}`,
                    "agent",
                    agent().name,
                  )
                )}</Each>
              </Scroll>
            </View>
          </If>
          <View class={compact() ? "min-w-0 min-h-0 gap-1" : "flex-1 min-w-0 min-h-0 gap-1"}>
            <If when={rows().items.length > 0}>
              <List testID="model-list" each={rows().items} estimatedItemSize={40}
                keyExtractor={(item) => JSON.stringify([item.agentId,item.value,item.fromStarredPage])}
                style={{height:listHeight()}}>
                {(entry) => modelRow(entry)}
              </List>
            </If>
            <If when={status()}>
              <Text testID="model-status" class="px-2 py-2 text-(--size-label) text-muted-foreground" style={{numberOfLines:3}}>
                {status() ?? ""}
              </Text>
            </If>
          </View>
        </View>
        <If when={!props.profile}>
          <View class="flex-row items-center gap-1 border-t border-rule-soft pt-1">
            <If when={props.onSettings}><Press size="xs" label={t("picker.settings")} testID="picker-settings" onPress={() => {changeOpen(false); store.agentSettingsRequested.set(true); props.onSettings?.();}}>
              <Glyph mark="⚙" /><Text class="text-(--size-caption) text-muted-foreground">{t("picker.settings")}</Text>
            </Press></If>
            <View class="flex-1" />
            <If when={store.conversationId() && props.onReset}><IconButton mark="reset" small testID="agent-reset-session" label={t("composer.resetSession")} onPress={() => {changeOpen(false); props.onReset?.();}} /></If>
          </View>
        </If>
      </View>
    </Popover>
  );
}
