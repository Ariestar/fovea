import { effect, Scroll, signal, Text, View } from "nsh";
import type { InputRef } from "nsh";
import { Input, Popover } from "nsh/base";
import { Badge, Dot, Glyph, Press } from "./atoms";
import { transitionStyle } from "./motion";
import type { AgentInfo, PermissionPrompt } from "../model";
import type { FoveaStore } from "../store";
export interface ComposerProps {
  store: FoveaStore;
  /** Opens the Park panel when the composer is empty (supplied by Shell). */
  onOpenPark: () => void;
  /** Incremented by Shell when a command asks to focus the composer. */
  focusRequest: () => number;
}
interface PermissionBadgeInfo {
  text: string;
  tone: "neutral" | "danger" | "warn" | "muted";
  label: string;
}
function permissionInfo(store: FoveaStore): PermissionBadgeInfo {
  if (store.connection() !== "online") {
    return {
      text: "离线",
      tone: "muted",
      label: "离线：发送会把想法 Park 到本机，不会调用 Agent",
    };
  }
  const agent = store.agent();
  if (!agent) {
    return {
      text: "未配置 Agent",
      tone: "warn",
      label: "未配置 Agent：Send 不会执行，可选择 Agent 或先 Park",
    };
  }
  if (agent.permissionMode === "ask") {
    return {
      text: "Ask · 询问权限",
      tone: "neutral",
      label: "权限模式 Ask：Agent 执行前会询问权限",
    };
  }
  if (agent.permissionMode === "full_access") {
    return {
      text: "完全访问",
      tone: "danger",
      label: "警告：权限模式为完全访问，Agent 可能直接执行工具操作",
    };
  }
  return {
    text: "权限未声明",
    tone: "warn",
    label: "Agent 未声明权限模式，不会静默自动授权",
  };
}
function permissionBadgeClass(tone: PermissionBadgeInfo["tone"]): string {
  if (tone === "danger") return "bg-danger-bg text-danger border-danger";
  if (tone === "warn") return "bg-warn-bg text-warn border-rule-soft";
  if (tone === "neutral") return "bg-surface text-muted-foreground border-rule-soft";
  return "bg-surface text-subtle border-rule-soft";
}
function placeholder(store: FoveaStore): string {
  const agent = store.agent();
  if (store.connection() === "online" && agent) return `Message ${agent.name}…`;
  return "Message agent…";
}
function agentLabel(store: FoveaStore): string {
  const agent = store.agent();
  return agent ? agent.name : "未配置 Agent";
}
function agentSecondary(agent: AgentInfo): string {
  return agent.model ?? "ACP";
}
function agentPermissionLabel(agent: AgentInfo): string {
  if (agent.permissionMode === "full_access") return "完全访问";
  if (agent.permissionMode === "ask") return "Ask";
  return "权限未声明";
}
function homeProjectLabel(store: FoveaStore): string {
  const home = store.home();
  const homeName = home?.name ?? (store.connection() === "offline" ? "未连接" : "无 Home");
  // A conversation is still project-less; the workspace belongs to the selected Agent.
  const workspace = store.agent()?.workspace;
  return `${homeName} · ${workspace?.name ?? "无项目"}`;
}
function branchLabel(store: FoveaStore): string {
  const conversation = store.conversation();
  if (conversation) return conversation.title;
  const parentId = store.draftParentId();
  if (parentId) {
    const parent = store.conversations().find((item) => item.id === parentId);
    const kind = store.draftContextIds().length > 0 ? "分叉草稿" : "新分支草稿";
    return parent ? `${kind} · 承自 ${parent.title}` : kind;
  }
  return store.connection() === "online" ? "新对话" : "本机草稿";
}
function contextLabel(store: FoveaStore): string | null {
  const conversation = store.conversation();
  if (conversation) {
    if (conversation.contextMessageIds.length > 0) {
      return `上下文 ${conversation.contextMessageIds.length} 条`;
    }
    const home = store.homeId();
    const count = home ? store.messagesFor(home, conversation.id).length : 0;
    return count > 0 ? `消息 ${count} 条` : null;
  }
  const draftContext = store.draftContextIds().length;
  if (draftContext > 0) return `上下文 ${draftContext} 条`;
  return null;
}
function testIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}
function isAllowKind(kind: string): boolean {
  return kind.toLowerCase().includes("allow");
}
function permissionOptionClass(kind: string): string {
  return isAllowKind(kind)
    ? "bg-ink"
    : "border border-rule-soft bg-background";
}
function permissionOptionTextClass(kind: string): string {
  return isAllowKind(kind)
    ? "text-background font-medium"
    : "text-ink font-medium";
}
function permissionOptionKindClass(kind: string): string {
  return isAllowKind(kind)
    ? "text-background opacity-70"
    : "text-subtle";
}
export function Composer(props: ComposerProps) {
  const store = props.store;
  let inputRef: InputRef | null = null;
  let handledFocus = props.focusRequest();
  const agentOpen = signal(false);
  effect(() => {
    const request = props.focusRequest();
    if (request === handledFocus) return;
    handledFocus = request;
    inputRef?.focus();
  });
  const online = () => store.connection() === "online";
  const activeRun = () => store.currentRun();
  const cancelling = () => activeRun()?.status === "cancelling";
  const permissions = () => activeRun()?.permissions ?? [];
  const canSend = () => store.draft().trim().length > 0;
  const submitText = (text: string) => {
    if (!text.trim()) return;
    void store.send(text);
  };
  const sendFromButton = () => {
    inputRef?.commitComposition();
    setTimeout(() => submitText(store.draft()), 0);
  };
  const park = () => {
    if (store.parkDraft("输入框")) return;
    props.onOpenPark();
  };
  return (
    <View class="w-full flex-col gap-[8px]">
      <If when={store.notice()}>
        <Press
          onPress={() => store.dismissNotice()}
          label="关闭提示"
          class="justify-start gap-[8px] px-[10px] py-[7px] bg-surface"
        >
          <Text
            class="flex-1 text-(--size-caption) text-muted-foreground"
            style={{ numberOfLines: 2 }}
          >
            {store.notice() ?? ""}
          </Text>
          <Glyph mark="×" />
        </Press>
      </If>

      <If when={permissions().length > 0}>
        <View testID="permission-requests" class="flex-col gap-[6px]">
          <Each of={permissions()} key={(prompt) => prompt.requestId}>
            {(prompt) => (
              <PermissionCard store={store} prompt={prompt} cancelling={cancelling} />
            )}
          </Each>
        </View>
      </If>

      <View class="rounded-(--radius-panel) border border-rule bg-card px-[14px] pt-[12px] pb-[9px] gap-[8px] focus-within:border-ring">
        <Input
          testID="composer"
          accessibilityLabel="消息输入"
          ref={(node) => {
            inputRef = node;
          }}
          value={store.draft()}
          onChange={(event) => {
            const key = store.draftKey();
            if (key) store.setDraft(key, event.value);
          }}
          onSubmit={(event) => submitText(event.text)}
          multiline
          submitBehavior="submit"
          returnKeyType="send"
          placeholder={placeholder(store)}
          class="w-full min-h-[44px] max-h-[180px] bg-card text-(--size-body) leading-[1.6] text-ink placeholder:text-subtle caret-ink"
          scrollbar={false}
        />
        <View class="flex-row items-center gap-[6px]">
          <PermissionBadge store={store} />
          <View class="flex-1 min-w-0" />
          <If when={online()}>
            <Popover
              open={agentOpen()}
              onOpenChange={(event) => agentOpen.set(event.open)}
              placement="top"
              align="start"
              offset={8}
              popupClass="w-[340px] rounded-(--radius-panel) border border-rule bg-popover p-[8px]"
              popupStyle={transitionStyle("opacity, transform", "fast", "enter")}
              popupStartingStyle={{ opacity: 0, transform: "translateY(8px) scale(0.97)" }}
              popupEndingStyle={{ opacity: 0, transform: "translateY(4px) scale(0.98)" }}
              trigger={
                <Press
                  label="选择 Agent（Agent scope）"
                  testID="agent-chip"
                  expanded={agentOpen()}
                  class="h-[30px] px-[8px] bg-surface min-w-0 max-w-[46%]"
                  style={transitionStyle("background-color, opacity", "fast")}
                >
                  <Glyph mark="◇" />
                  <Text
                    class="ml-[5px] shrink min-w-0 text-(--size-label) text-muted-foreground"
                    style={{ numberOfLines: 1 }}
                  >
                    {agentLabel(store)}
                  </Text>
                  <If when={store.agent()?.model}>
                    <Text
                      class="ml-[5px] shrink text-(--size-caption) font-mono text-subtle"
                      style={{ numberOfLines: 1 }}
                    >
                      {store.agent()?.model ?? ""}
                    </Text>
                  </If>
                  <Glyph mark="▾" class="ml-[4px]" />
                </Press>
              }
            >
              <View class="flex-col gap-[2px]">
                <View class="flex-row items-center gap-[8px] px-[6px] pt-[2px] pb-[7px]">
                  <Glyph mark="◇" />
                  <Text class="flex-1 text-(--size-title) font-semibold text-ink">Agent scope</Text>
                  <Text class="text-(--size-caption) font-mono text-subtle">
                    {store.agents().length}
                  </Text>
                  <Press
                    onPress={() => agentOpen.set(false)}
                    label="关闭 Agent scope"
                    class="w-[26px] h-[26px]"
                  >
                    <Glyph mark="×" />
                  </Press>
                </View>
                <Scroll class="max-h-[320px]" contentClass="flex-col gap-[3px]">
                  <Each of={store.agents()} key={(agent) => agent.id}>
                    {(agent) => (
                      <Press
                        testID={`agent-option-${agent().id}`}
                        label={`选择 ${agent().name}`}
                        onPress={() => {
                          store.selectAgent(agent().id);
                          agentOpen.set(false);
                        }}
                        class={`w-full min-h-[56px] px-[8px] py-[8px] justify-start gap-[9px] rounded-(--radius-control) border ${
                          store.selectedAgentId() === agent().id
                            ? "border-ring bg-surface"
                            : "border-transparent"
                        }`}
                        style={transitionStyle("background-color, border-color, opacity", "fast")}
                      >
                        <View
                          class={`w-[30px] h-[30px] shrink-0 items-center justify-center rounded-(--radius-control) border ${
                            store.selectedAgentId() === agent().id
                              ? "border-rule-soft bg-card"
                              : "border-transparent bg-surface"
                          }`}
                        >
                          <Glyph mark="✧" />
                        </View>
                        <View class="flex-1 min-w-0 flex-col gap-[2px]">
                          <Text
                            class="text-(--size-label) font-semibold text-ink"
                            style={{ numberOfLines: 1 }}
                          >
                            {agent().name}
                          </Text>
                          <Text
                            class="text-(--size-caption) text-muted-foreground"
                            style={{ numberOfLines: 1 }}
                          >
                            {agentSecondary(agent())}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-[6px] shrink-0">
                          <Badge
                            text={agentPermissionLabel(agent())}
                            tone={agent().permissionMode === "full_access" ? "danger" : "plain"}
                          />
                          <If when={store.selectedAgentId() === agent().id}>
                            <Dot tone="ok" />
                          </If>
                        </View>
                      </Press>
                    )}
                  </Each>
                  <If when={store.agents().length === 0}>
                    <View class="flex-col gap-[4px] px-[8px] py-[10px]">
                      <Text class="text-(--size-label) text-ink">未配置 Agent</Text>
                      <Text class="text-(--size-caption) text-muted-foreground">
                        在 fovead 配置后才能 Send。
                      </Text>
                    </View>
                  </If>
                </Scroll>
              </View>
            </Popover>
          </If>
          <Press
            onPress={park}
            label="Park 想法"
            testID="composer-stash"
            class="h-[30px] px-[8px] border border-rule-soft"
          >
            <Text class="text-(--size-label) text-muted-foreground">Park</Text>
          </Press>
          <If
            when={activeRun()}
            else={
              <Press
                onPress={sendFromButton}
                disabled={!canSend()}
                label={online() ? "发送" : "发送（离线时 Park）"}
                testID="send"
                class="w-[32px] h-[32px] rounded-full bg-ink"
              >
                <Text class="text-(--size-body) text-background font-medium">↑</Text>
              </Press>
            }
          >
            <Press
              onPress={() => store.cancelRun()}
              label="取消当前回复"
              testID="cancel-run"
              class="h-[30px] px-[10px] rounded-full border border-rule-soft"
            >
              <Dot tone="run" />
              <Text class="ml-[5px] text-(--size-label) text-ink">
                {activeRun()?.status === "cancelling" ? "取消中…" : "取消"}
              </Text>
            </Press>
          </If>
        </View>
        <View class="h-px bg-rule-soft" />
        <View testID="composer-info" class="flex-row items-center gap-[7px] min-w-0">
          <Text
            testID="composer-home"
            class="shrink text-(--size-caption) text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {homeProjectLabel(store)}
          </Text>
          <Text class="text-(--size-caption) text-subtle">·</Text>
          <Text
            testID="composer-branch"
            class="flex-1 shrink min-w-0 text-(--size-caption) text-muted-foreground"
            style={{ numberOfLines: 1 }}
          >
            {branchLabel(store)}
          </Text>
          <If when={contextLabel(store)}>
            <Text
              testID="composer-context"
              class="shrink text-(--size-caption) font-mono text-subtle"
              style={{ numberOfLines: 1 }}
            >
              {contextLabel(store) ?? ""}
            </Text>
          </If>
        </View>
      </View>

    </View>
  );
}
function PermissionBadge(props: { store: FoveaStore }) {
  const info = () => permissionInfo(props.store);
  return (
    <View
      testID="permission-badge"
      accessibilityLabel={info().label}
      class={`h-[26px] shrink-0 flex-row items-center rounded-full border px-[8px] ${permissionBadgeClass(info().tone)}`}
    >
      <If when={info().tone === "danger"}>
        <Dot tone="error" />
      </If>
      <Text
        testID="permission-label"
        class={`text-(--size-caption) font-medium ${info().tone === "danger" ? "ml-[5px]" : ""}`}
        style={{ numberOfLines: 1 }}
      >
        {info().text}
      </Text>
    </View>
  );
}
function PermissionCard(props: {
  store: FoveaStore;
  prompt: () => PermissionPrompt;
  cancelling: () => boolean;
}) {
  const busy = () => props.prompt().busy;
  const disabled = () => busy() || props.cancelling();
  const pendingName = () => {
    const prompt = props.prompt();
    if (prompt.pendingOptionId === null) return "取消";
    return (
      prompt.options.find((option) => option.optionId === prompt.pendingOptionId)?.name ??
      prompt.pendingOptionId
    );
  };
  return (
    <View
      testID={`permission-${testIdPart(props.prompt().requestId)}`}
      class="rounded-(--radius-panel) border border-rule bg-card px-[12px] py-[10px] gap-[7px]"
    >
      <View class="flex-row items-center gap-[7px]">
        <Dot tone={props.cancelling() ? "idle" : "run"} />
        <Text class="text-(--size-caption) font-mono text-subtle">权限请求</Text>
        <Text
          class="flex-1 shrink min-w-0 text-(--size-label) font-medium text-ink"
          style={{ numberOfLines: 1 }}
        >
          {props.prompt().title}
        </Text>
      </View>
      <View class="flex-col gap-[5px]">
        <Each of={props.prompt().options} key={(option) => option.optionId}>
          {(option, index) => (
            <Press
              testID={`permission-option-${testIdPart(props.prompt().requestId)}-${index()}`}
              label={`权限选项：${option().name}`}
              disabled={disabled()}
              onPress={() => {
                props.store.decidePermission(props.prompt().requestId, option().optionId);
              }}
              class={`h-[32px] px-[10px] justify-start gap-[8px] ${permissionOptionClass(option().kind)}`}
            >
              <Text class={`text-(--size-label) ${permissionOptionTextClass(option().kind)}`}>
                {option().name}
              </Text>
              <Text
                class={`ml-auto text-(--size-caption) font-mono ${permissionOptionKindClass(option().kind)}`}
                style={{ numberOfLines: 1 }}
              >
                {option().kind}
              </Text>
            </Press>
          )}
        </Each>
      </View>
      <View class="flex-row items-center gap-[8px]">
        <If when={props.prompt().error}>
          <Text
            class="flex-1 text-(--size-caption) text-danger"
            style={{ numberOfLines: 2 }}
          >
            未送达：{props.prompt().error ?? ""}
          </Text>
        </If>
        <If when={busy()}>
          <Text class="flex-1 text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.cancelling() ? "正在取消，等待清理…" : `处理中… ${pendingName()}`}
          </Text>
        </If>
        <If when={!busy() && !props.cancelling() && !props.prompt().error}>
          <Text class="flex-1 text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
            由你决定；发送前 Agent 会等待
          </Text>
        </If>
        <Press
          testID={`permission-cancel-${testIdPart(props.prompt().requestId)}`}
          label="取消这次权限请求"
          disabled={disabled()}
          onPress={() => {
            props.store.decidePermission(props.prompt().requestId, null);
          }}
          class="h-[26px] px-[7px]"
        >
          <Text class="text-(--size-caption) text-muted-foreground">取消请求</Text>
        </Press>
      </View>
    </View>
  );
}
