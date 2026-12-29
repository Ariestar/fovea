import { Scroll, signal, Text, View } from "nsh";
import { Dialog, Input, Tab, Tabs } from "nsh/base";
import { Badge, Glyph, Press } from "./atoms";
import { dialogActionClass, dialogClass, fieldClass, Labeled } from "./dialogParts";
import type { PermissionMode } from "../transport";
import type { AgentInfo } from "../model";
import type { FoveaStore } from "../store";

type Section = "projects" | "agents";

function AgentRow(props: {
  agent: () => AgentInfo;
  projectName: () => string;
  active: () => boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <View
      testID={`agent-row-${props.agent().id}`}
      class={`flex-row items-center gap-[8px] px-[8px] py-[6px] rounded-(--radius-control) border ${
        props.active() ? "border-ring bg-surface" : "border-transparent"
      }`}
    >
      <Press
        onPress={props.onEdit}
        label={`编辑 Agent ${props.agent().name}`}
        class="flex-1 min-w-0 justify-start gap-[8px]"
      >
        <View class="flex-col flex-1 min-w-0 gap-[1px]">
          <Text class="text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
            {props.agent().name}
          </Text>
          <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
            {props.agent().model ?? "未设模型"} · {props.projectName()} · {props.agent().executable ?? ""}
          </Text>
        </View>
        {props.agent().permissionMode === "full_access" ? (
          <Badge text="完全访问" tone="danger" />
        ) : (
          <Badge text="Ask" />
        )}
      </Press>
      <Press
        testID={`agent-delete-${props.agent().id}`}
        onPress={props.onDelete}
        label={`删除 Agent ${props.agent().name}`}
        class="h-[26px] px-[7px]"
      >
        <Text class="text-(--size-caption) text-danger">删除</Text>
      </Press>
    </View>
  );
}

export function WorkbenchSettings(props: {
  store: FoveaStore;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const store = props.store;
  const section = signal<Section>("projects");
  const projectName = signal("");
  const projectPath = signal("");

  const editingId = signal<string | null>(null);
  const agentName = signal("");
  const agentExecutable = signal("");
  const agentArgs = signal("");
  const agentModel = signal("");
  const agentProjectId = signal<string | null>(null);
  const agentMode = signal<PermissionMode>("ask");

  const resetAgentForm = () => {
    editingId.set(null);
    agentName.set("");
    agentExecutable.set("");
    agentArgs.set("");
    agentModel.set("");
    agentProjectId.set(store.projects()[0]?.id ?? null);
    agentMode.set("ask");
  };
  const editAgent = (agent: AgentInfo) => {
    editingId.set(agent.id);
    agentName.set(agent.name);
    agentExecutable.set(agent.executable ?? "");
    agentArgs.set((agent.args ?? []).join("\n"));
    agentModel.set(agent.model ?? "");
    agentProjectId.set(agent.projectId ?? null);
    agentMode.set(agent.permissionMode ?? "ask");
  };
  const addProject = async () => {
    const created = await store.createProject(projectName(), projectPath());
    if (created) {
      projectName.set("");
      projectPath.set("");
    }
  };
  const saveAgent = async () => {
    const saved = await store.saveAgent({
      ...(editingId() ? { id: editingId() as string } : {}),
      name: agentName(),
      executable: agentExecutable(),
      args: agentArgs()
        .split(/\r?\n/)
        .map((arg) => arg.trim())
        .filter((arg) => arg.length > 0),
      projectId: agentProjectId(),
      model: agentModel(),
      permissionMode: agentMode(),
    });
    if (saved) resetAgentForm();
  };
  const projectNameOf = (projectId?: string | null) =>
    store.projects().find((project) => project.id === projectId)?.name ?? "无项目";

  return (
    <Dialog
      animation="fade"
      open={props.open}
      onOpenChange={(event) => props.onOpenChange(event.open)}
      accessibilityLabel="工作区与 Agent"
      class={`${dialogClass} max-w-[640px] max-h-[82%]`}
      backdropClass="bg-scrim/30"
    >
      <View class="flex-row items-center gap-[8px]">
        <Glyph mark="⚙" />
        <Text class="text-(--size-title) font-semibold text-ink flex-1">工作区与 Agent</Text>
        <Press
          testID="workbench-close"
          onPress={() => props.onOpenChange(false)}
          label="关闭工作区与 Agent"
          class="w-[26px] h-[26px]"
        >
          <Glyph mark="×" />
        </Press>
      </View>

      <Text class="text-(--size-caption) text-subtle leading-[1.6]">
        项目是对话可绑定的工作目录；Agent 配置可执行文件、默认项目、模型与权限。所有配置保存在当前 Home。
      </Text>

      <Tabs class="flex-row gap-[4px]" accessibilityLabel="工作区设置分区">
        <Tab
          testID="workbench-tab-projects"
          selected={section() === "projects"}
          onPress={() => section.set("projects")}
          class="h-[30px] px-[10px] items-center justify-center rounded-(--radius-control) border border-transparent selected:border-rule-soft selected:bg-surface"
        >
          <Text class="text-(--size-label) text-ink">Projects · {store.projects().length}</Text>
        </Tab>
        <Tab
          testID="workbench-tab-agents"
          selected={section() === "agents"}
          onPress={() => section.set("agents")}
          class="h-[30px] px-[10px] items-center justify-center rounded-(--radius-control) border border-transparent selected:border-rule-soft selected:bg-surface"
        >
          <Text class="text-(--size-label) text-ink">Agents · {store.agents().length}</Text>
        </Tab>
      </Tabs>

      <If when={store.notice()}>
        <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
          {store.notice() ?? ""}
        </Text>
      </If>

      <If when={section() === "projects"}>
        <Scroll class="max-h-[380px]" contentClass="flex-col gap-[8px]">
          <View class="flex-col gap-[2px]">
            <Each of={store.projects()} key={(project) => project.id}>
              {(project) => (
                <View
                  testID={`project-row-${project().id}`}
                  class="flex-row items-center gap-[8px] px-[8px] py-[6px] rounded-(--radius-control) border border-rule-soft bg-surface"
                >
                  <View class="flex-col flex-1 min-w-0 gap-[1px]">
                    <Text class="text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
                      {project().name}
                    </Text>
                    <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                      {project().path}
                    </Text>
                  </View>
                  <Press
                    testID={`project-delete-${project().id}`}
                    onPress={() => void store.deleteProject(project().id)}
                    label={`删除项目 ${project().name}`}
                    class="h-[26px] px-[7px]"
                  >
                    <Text class="text-(--size-caption) text-danger">删除</Text>
                  </Press>
                </View>
              )}
            </Each>
            <If when={store.projects().length === 0}>
              <Text class="py-[10px] text-(--size-caption) text-subtle">
                还没有项目。添加一个本机文件夹后即可运行文件、Git、终端与 Agent。
              </Text>
            </If>
          </View>

          <View class="border-t border-rule-soft pt-[8px] flex-col gap-[7px]">
            <Text class="text-(--size-caption) font-mono text-subtle">添加项目</Text>
            <Labeled label="名称">
              <Input
                testID="project-name-input"
                value={projectName()}
                onChange={(event) => projectName.set(event.value)}
                placeholder="如 fovea"
                class={fieldClass}
              />
            </Labeled>
            <Labeled label="绝对路径">
              <Input
                testID="project-path-input"
                value={projectPath()}
                onChange={(event) => projectPath.set(event.value)}
                placeholder="如 C:\dev\fovea 或 /home/me/fovea"
                autoCapitalize="none"
                autoCorrect={false}
                class={fieldClass}
              />
            </Labeled>
            <Press
              testID="project-add"
              onPress={() => void addProject()}
              disabled={!projectName().trim() || !projectPath().trim()}
              class="h-[30px] px-[12px] self-start bg-ink"
            >
              <Text class="text-(--size-label) text-background font-medium">添加项目</Text>
            </Press>
          </View>
        </Scroll>
      </If>

      <If when={section() === "agents"}>
        <Scroll class="max-h-[430px]" contentClass="flex-col gap-[8px]">
          <View class="flex-col gap-[2px]">
            <Each of={store.agents()} key={(agent) => agent.id}>
              {(agent) => (
                <AgentRow
                  agent={agent}
                  projectName={() => projectNameOf(agent().projectId)}
                  active={() => editingId() === agent().id}
                  onEdit={() => editAgent(agent())}
                  onDelete={() => {
                    void store.deleteAgent(agent().id).then((ok) => {
                      if (ok && editingId() === agent().id) resetAgentForm();
                    });
                  }}
                />
              )}
            </Each>
            <If when={store.agents().length === 0}>
              <Text class="py-[10px] text-(--size-caption) text-subtle">
                还没有 Agent。添加一个 ACP 可执行文件后即可在当前 Home 发消息。
              </Text>
            </If>
          </View>

          <View class="border-t border-rule-soft pt-[8px] flex-col gap-[7px]">
            <View class="flex-row items-center">
              <Text class="flex-1 text-(--size-caption) font-mono text-subtle">
                {editingId() ? `编辑 Agent · ${editingId()}` : "新建 Agent"}
              </Text>
              <If when={editingId()}>
                <Press
                  testID="agent-cancel-edit"
                  onPress={resetAgentForm}
                  class="h-[24px] px-[6px]"
                >
                  <Text class="text-(--size-caption) text-muted-foreground">取消编辑</Text>
                </Press>
              </If>
            </View>
            <Labeled label="名称">
              <Input
                testID="agent-name-input"
                value={agentName()}
                onChange={(event) => agentName.set(event.value)}
                placeholder="如 Claude Code"
                class={fieldClass}
              />
            </Labeled>
            <Labeled label="ACP 可执行文件（绝对路径）">
              <Input
                testID="agent-executable-input"
                value={agentExecutable()}
                onChange={(event) => agentExecutable.set(event.value)}
                placeholder="如 /usr/local/bin/claude-agent-acp"
                autoCapitalize="none"
                autoCorrect={false}
                class={fieldClass}
              />
            </Labeled>
            <Labeled label="启动参数（每行一个）">
              <Input
                testID="agent-args-input"
                value={agentArgs()}
                onChange={(event) => agentArgs.set(event.value)}
                placeholder={"--acp"}
                multiline
                submitBehavior="newline"
                class="w-full min-h-[54px] max-h-[96px] px-[9px] py-[7px] rounded-(--radius-control) border border-rule-soft bg-background text-(--size-label) text-ink"
                scrollbar={false}
              />
            </Labeled>
            <Labeled label="模型（可选）">
              <Input
                testID="agent-model-input"
                value={agentModel()}
                onChange={(event) => agentModel.set(event.value)}
                placeholder="如 claude-sonnet-5-6"
                autoCapitalize="none"
                autoCorrect={false}
                class={fieldClass}
              />
            </Labeled>
            <Labeled label="默认项目">
              <View class="flex-row flex-wrap gap-[4px]">
                <Press
                  testID="agent-project-none"
                  onPress={() => agentProjectId.set(null)}
                  class={`h-[28px] px-[8px] rounded-(--radius-control) border ${
                    agentProjectId() === null ? "border-ring bg-surface" : "border-rule-soft"
                  }`}
                >
                  <Text class="text-(--size-label) text-muted-foreground">无项目</Text>
                </Press>
                <Each of={store.projects()} key={(project) => project.id}>
                  {(project, index) => (
                    <Press
                      testID={`agent-project-option-${index()}`}
                      onPress={() => agentProjectId.set(project().id)}
                      class={`h-[28px] px-[8px] rounded-(--radius-control) border ${
                        agentProjectId() === project().id
                          ? "border-ring bg-surface"
                          : "border-rule-soft"
                      }`}
                    >
                      <Text class="text-(--size-label) text-ink">{project().name}</Text>
                    </Press>
                  )}
                </Each>
              </View>
            </Labeled>
            <Labeled label="权限模式">
              <Tabs class="flex-row gap-[4px]" accessibilityLabel="Agent 权限模式">
                <Tab
                  testID="agent-mode-ask"
                  selected={agentMode() === "ask"}
                  onPress={() => agentMode.set("ask")}
                  class="h-[28px] px-[10px] items-center justify-center rounded-(--radius-control) border border-rule-soft selected:border-ring selected:bg-surface"
                >
                  <Text class="text-(--size-label) text-ink">Ask · 询问权限</Text>
                </Tab>
                <Tab
                  testID="agent-mode-full_access"
                  selected={agentMode() === "full_access"}
                  onPress={() => agentMode.set("full_access")}
                  class="h-[28px] px-[10px] items-center justify-center rounded-(--radius-control) border border-rule-soft selected:border-danger selected:bg-danger-bg"
                >
                  <Text class="text-(--size-label) text-danger">完全访问</Text>
                </Tab>
              </Tabs>
            </Labeled>
            <Press
              testID="agent-save"
              onPress={() => void saveAgent()}
              disabled={!agentName().trim() || !agentExecutable().trim()}
              class="h-[30px] px-[12px] self-start bg-ink"
            >
              <Text class="text-(--size-label) text-background font-medium">
                {editingId() ? "保存修改" : "添加 Agent"}
              </Text>
            </Press>
          </View>
        </Scroll>
      </If>

      <View class="flex-row items-center justify-end gap-[6px]">
        <Press
          onPress={() => props.onOpenChange(false)}
          label="关闭"
          class={`${dialogActionClass} border border-rule-soft`}
        >
          <Text class="text-(--size-label) text-muted-foreground">完成</Text>
        </Press>
      </View>
    </Dialog>
  );
}
