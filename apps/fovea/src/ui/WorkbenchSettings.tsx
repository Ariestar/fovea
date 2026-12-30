import { effect, signal, Text, View } from "nsh";
import { Badge, Glyph, IconButton, Press } from "./atoms";
import { areaClass, fieldClass, Labeled } from "./dialogParts";
import type { PermissionMode } from "../transport";
import type { AgentInfo } from "../model";
import type { AgentIntegrations, AgentModelConfig, AgentProbe, DetectedAgent, FoveaStore } from "../store";
import { t } from "nsh/i18n";
import { agentCapabilityLedger, capabilityStatusLabel } from "./agentCapabilityLedger";
import { Input, Tabs, TabsList, TabsTrigger, Textarea } from "nsh-ui";

type Section = "projects" | "agents";

function AgentRow(props: {
  agent: () => AgentInfo;
  projectName: () => string;
  active: () => boolean;
  probe: () => AgentProbe | null;
  probing: () => boolean;
  modelConfig: () => AgentModelConfig | null;
  commands: () => { name: string; description: string }[];
  integrations: () => AgentIntegrations | null;
  modes: () => { id: string; name: string }[];
  online: boolean;
  onEdit: () => void;
  onTui: () => void;
  onProbe: () => void;
  onDelete: () => void;
}) {
  const modelLine = () => {
    const config = props.modelConfig();
    if (!config) return null;
    if (config.models.length === 0) return t("workbench.noModels");
    const current = config.current ? t("workbench.modelCurrent", { model: config.current }) : "";
    return `${t("workbench.modelsSummary", { count: config.models.length })}${current}`;
  };
  return (
    <View
      testID={`agent-row-${props.agent().id}`}
      class={`flex-col gap-[6px] px-[8px] py-[10px] rounded-(--radius-control) border ${
        props.active() ? "border-rule bg-surface" : "border-transparent"
      }`}
    >
      <View class="flex-row items-center flex-wrap gap-[6px]">
        <Press
          onPress={props.onEdit}
          label={`${t("common.edit")} · ${props.agent().name}`}
          class="flex-1 min-w-[204px] justify-start gap-[8px]"
        >
          <Glyph mark="agent" />
          <View class="flex-col flex-1 min-w-0 gap-[4px]">
            <Text class="text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
              {props.agent().name}
            </Text>
            <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
              {props.agent().model ?? t("workbench.noModelSet")} · {props.projectName()} · {props.agent().executable ?? ""}
            </Text>
          </View>
          {props.agent().permissionMode === "full_access" ? (
            <Badge text={t("workbench.permissionFull")} tone="danger" />
          ) : (
            <Badge text={t("composer.ask")} />
          )}
        </Press>
        <IconButton mark=">_" disabled={!props.agent().interactive} testID={`agent-tui-${props.agent().id}`} onPress={props.onTui} label={t("workbench.openTui")} />
        <Press
          testID={`agent-probe-${props.agent().id}`}
          onPress={props.onProbe}
          disabled={props.probing()}
          label={t("workbench.checkAgent", { name: props.agent().name })}
          class="h-[26px] px-[7px]"
        >
          <Text class="text-(--size-caption) text-muted-foreground">
            {props.probing() ? t("workbench.probing") : t("workbench.probe")}
          </Text>
        </Press>
        <IconButton mark="trash" testID={`agent-delete-${props.agent().id}`} onPress={props.onDelete}
          label={t("workbench.deleteAgent", { name: props.agent().name })} />
      </View>
      <If when={props.probe()}>
        <View class="flex-row items-center gap-[6px]">
          <Badge text={props.probe()?.ok ? t("common.available") : t("common.unavailable")} tone={props.probe()?.ok ? "ok" : "danger"} />
          <Text
            testID={`agent-probe-result-${props.agent().id}`}
            class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
            style={{ numberOfLines: 1 }}
          >
            {props.probe()?.version ?? props.probe()?.detail ?? props.probe()?.executable ?? ""}
          </Text>
        </View>
      </If>
      <If when={modelLine()}>
        <Text
          testID={`agent-models-${props.agent().id}`}
          class="text-(--size-caption) font-mono text-subtle"
          style={{ numberOfLines: 1 }}
        >
          {modelLine() ?? ""}
        </Text>
      </If>
      <If when={props.modes().length > 0 || props.commands().length > 0}>
        <Text
          testID={`agent-capabilities-${props.agent().id}`}
          class="text-(--size-caption) font-mono text-subtle"
          style={{ numberOfLines: 1 }}
        >
          {t("workbench.capabilities", {
            modes: props.modes().length,
            commands: props.commands().length,
          })}
        </Text>
      </If>
      <If when={props.modes().length > 0}>
        <Text
          testID={`agent-modes-${props.agent().id}`}
          class="text-(--size-caption) font-mono text-subtle"
          style={{ numberOfLines: 1 }}
        >
          {props.modes().map((mode) => mode.name).join(" · ")}
        </Text>
      </If>
      <View testID={`agent-ledger-${props.agent().id}`} class="flex-col gap-[2px]">
        <Text class="text-(--size-caption) font-medium text-subtle">{t("workbench.ledger.acp")} · {t("workbench.ledger.models")} · {t("workbench.ledger.tui")}</Text>
        <Each
          of={agentCapabilityLedger({
            agent: props.agent(),
            probe: props.probe(),
            config: props.modelConfig(),
            commands: props.commands(),
            integrations: props.integrations(),
            online: props.online,
          })}
          key={(entry) => entry.id}
        >
          {(entry) => (
            <Text
              testID={`agent-ledger-${props.agent().id}-${entry().id}`}
              class={`text-(--size-caption) leading-[1.5] ${
                entry().status === "observed" || entry().status === "declared" || entry().status === "available"
                  ? "text-muted-foreground"
                  : entry().status === "unsupported"
                    ? "text-warn"
                    : "text-subtle"
              }`}
            >
              {entry().label}: {capabilityStatusLabel(entry().status)} · {entry().detail}
            </Text>
          )}
        </Each>
      </View>
      <If when={props.commands().length > 0}>
        <Text
          testID={`agent-commands-${props.agent().id}`}
          class="text-(--size-caption) font-mono text-subtle"
          style={{ numberOfLines: 1 }}
        >
          {props.commands().map((command) => `/${command.name}`).join(" ")}
        </Text>
      </If>
    </View>
  );
}

export function WorkbenchSettings(props: { store: FoveaStore }) {
  const store = props.store;
  const section = signal<Section>("projects");
  const projectName = signal("");
  const projectPath = signal("");
  const probingId = signal<string | null>(null);
  const probingProject = signal<string | null>(null);
  if (store.connection() === "online" && store.detectedAgents().length === 0) {
    void store.discoverAgents();
  }
  effect(() => {
    if (store.connection() !== "online") return;
    const loaded = store.agentIntegrations();
    for (const agent of store.agents()) {
      if (!(agent.id in loaded)) void store.loadAgentIntegrations(agent.id);
    }
  });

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
  const probeProject = async (projectId: string) => {
    if (probingProject()) return;
    probingProject.set(projectId);
    await store.probeProject(projectId);
    probingProject.set(null);
  };
  const probeAgent = async (agentId: string) => {
    if (probingId()) return;
    probingId.set(agentId);
    await store.probeAgent(agentId);
    probingId.set(null);
  };
  const addDetected = async (detected: DetectedAgent) => {
    const saved = await store.saveAgent({
      name: detected.name,
      executable: detected.executable,
      args: detected.args,
      projectId: store.projects()[0]?.id ?? null,
      model: null,
      permissionMode: "ask",
    });
    if (saved) store.showNotice(t("workbench.agentAdded", { name: detected.name }));
  };
  const projectNameOf = (projectId?: string | null) =>
    store.projects().find((project) => project.id === projectId)?.name ?? t("workbench.noProject");

  return (
    <View class="flex-col gap-[20px]">
      <Tabs value={section()} onChange={({ value }) => section.set(value as "projects" | "agents")}>
        <TabsList accessibilityLabel={t("settings.nav.workspace")} class="self-start">
          <TabsTrigger value="projects" testID="workbench-tab-projects">
            {`${t("workbench.projectSection")} · ${store.projects().length}`}
          </TabsTrigger>
          <TabsTrigger value="agents" testID="workbench-tab-agents">
            {`${t("workbench.agentSection")} · ${store.agents().length}`}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <If when={store.notice()}>
        <Text class="text-(--size-caption) text-danger" style={{ numberOfLines: 3 }}>
          {store.notice() ?? ""}
        </Text>
      </If>

      <If when={section() === "projects"}>
        <View class="flex-col gap-[20px]">
          <View class="flex-col gap-[2px]">
            <Each of={store.projects()} key={(project) => project.id}>
              {(project) => (
                <View
                  testID={`project-row-${project().id}`}
                  class="flex-col gap-[4px] px-[8px] py-[6px] rounded-(--radius-control) border border-rule-soft bg-surface"
                >
                  <View class="flex-row items-center gap-[8px]">
                    <View class="flex-col flex-1 min-w-0 gap-[1px]">
                      <Text class="text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
                        {project().name}
                      </Text>
                      <Text class="text-(--size-caption) font-mono text-subtle" style={{ numberOfLines: 1 }}>
                        {project().path}
                      </Text>
                    </View>
                    <Press
                      testID={`project-probe-${project().id}`}
                      onPress={() => void probeProject(project().id)}
                      disabled={probingProject() === project().id}
                      label={t("workbench.checkProject", { name: project().name })}
                      class="h-[26px] px-[7px]"
                    >
                      <Text class="text-(--size-caption) text-muted-foreground">
                        {probingProject() === project().id ? t("workbench.probing") : t("workbench.probe")}
                      </Text>
                    </Press>
                    <Press
                      testID={`project-delete-${project().id}`}
                      onPress={() => void store.deleteProject(project().id)}
                      label={t("workbench.deleteProject", { name: project().name })}
                      class="h-[26px] px-[7px]"
                    >
                      <Text class="text-(--size-caption) text-danger">{t("common.delete")}</Text>
                    </Press>
                  </View>
                  <If when={store.projectProbes()[project().id]}>
                    <View class="flex-row items-center gap-[6px]">
                      <Badge
                        text={store.projectProbes()[project().id]?.ok ? t("common.available") : t("common.unavailable")}
                        tone={store.projectProbes()[project().id]?.ok ? "ok" : "danger"}
                      />
                      <Text
                        testID={`project-probe-result-${project().id}`}
                        class="flex-1 min-w-0 text-(--size-caption) font-mono text-subtle"
                        style={{ numberOfLines: 1 }}
                      >
                        {store.projectProbes()[project().id]?.ok
                          ? store.projectProbes()[project().id]?.path ?? ""
                          : store.projectProbes()[project().id]?.detail ?? ""}
                      </Text>
                    </View>
                  </If>
                </View>
              )}
            </Each>
            <If when={store.projects().length === 0}>
              <Text class="py-[10px] text-(--size-caption) text-subtle">
                {t("workbench.noProjects")}
              </Text>
            </If>
          </View>

          <View class="border-t border-rule-soft pt-[16px] flex-col gap-[14px]">
            <Text class="text-(--size-body) font-semibold text-ink">{t("workbench.addProject")}</Text>
            <Labeled label={t("workbench.name")}>
              <Input
                testID="project-name-input"
                accessibilityLabel={t("workbench.name")}
                value={projectName()}
                onChange={(event) => projectName.set(event.value)}
                placeholder={t("workbench.projectNamePlaceholder")}
                class={fieldClass}
              />
            </Labeled>
            <Labeled label={t("workbench.projectPath")}>
              <Input
                testID="project-path-input"
                accessibilityLabel={t("workbench.projectPath")}
                value={projectPath()}
                onChange={(event) => projectPath.set(event.value)}
                placeholder={t("workbench.projectPathPlaceholder")}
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
              <Text class="text-(--size-label) text-background font-medium">{t("workbench.addProject")}</Text>
            </Press>
          </View>
        </View>
      </If>

      <If when={section() === "agents"}>
        <View class="flex-col gap-[20px]">
          <View class="flex-col gap-[2px]">
            <Each of={store.agents()} key={(agent) => agent.id}>
              {(agent) => (
                <AgentRow
                  agent={agent}
                  projectName={() => projectNameOf(agent().projectId)}
                  active={() => editingId() === agent().id}
                  probe={() => store.agentProbes()[agent().id] ?? null}
                  probing={() => probingId() === agent().id}
                  modelConfig={() => store.agentModelConfig(agent().id)}
                  commands={() => store.commandsForAgent(agent().id)}
                  integrations={() => store.agentIntegrations()[agent().id] ?? null}
                  modes={() => store.agentModesForAgent(agent().id)}
                  online={store.connection() === "online"}
                  onEdit={() => editAgent(agent())}
                  onTui={() => {
                    store.selectAgent(agent().id);
                    store.rightTab.set("terminal");
                    void store.startAgentTui();
                  }}
                  onProbe={() => void probeAgent(agent().id)}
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
                {t("workbench.noAgents")}
              </Text>
            </If>
          </View>

          <View
            testID="detected-agents"
            class="flex-col gap-[10px] border-t border-rule-soft pt-[16px]"
          >
            <View class="flex-row items-center gap-[6px]">
              <Text class="flex-1 text-(--size-body) font-semibold text-ink">{t("workbench.detected")}</Text>
              <Press
                testID="detected-agents-refresh"
                label={t("workbench.redetect")}
                onPress={() => {
                  store.detectedAgents.set([]);
                  void store.discoverAgents();
                }}
                class="h-[24px] px-[6px]"
              >
                <Text class="text-(--size-caption) text-muted-foreground">{t("common.refresh")}</Text>
              </Press>
            </View>
            <If when={store.detectingAgents()}>
              <Text class="text-(--size-caption) text-subtle">{t("workbench.detecting")}</Text>
            </If>
            <If when={!store.detectingAgents() && store.detectedAgents().length === 0}>
              <Text class="text-(--size-caption) text-subtle">{t("workbench.noAdapter")}</Text>
            </If>
            <Each of={store.detectedAgents()} key={(item) => item.id}>
              {(item) => (
                <View
                  testID={`detected-agent-${item().id}`}
                  class="flex-row items-center gap-[8px]"
                >
                  <View class="flex-1 min-w-0 flex-col gap-[1px]">
                    <Text class="text-(--size-label) font-medium text-ink">
                      {item().name}
                    </Text>
                    <Text
                      class="text-(--size-caption) font-mono text-subtle"
                      style={{ numberOfLines: 1 }}
                    >
                      {item().executable}
                    </Text>
                  </View>
                  <If
                    when={store
                      .agents()
                      .some((agent) => agent.executable === item().executable)}
                    else={
                      <Press
                        testID={`detected-agent-add-${item().id}`}
                        label={`${t("common.add")} · ${item().name}`}
                        onPress={() => void addDetected(item())}
                        class="h-[26px] px-[9px] rounded-(--radius-control) bg-ink"
                      >
                        <Text class="text-(--size-caption) text-background font-medium">{t("common.add")}</Text>
                      </Press>
                    }
                  >
                    <Badge text={t("workbench.added")} tone="ok" />
                  </If>
                </View>
              )}
            </Each>
          </View>

          <View class="border-t border-rule-soft pt-[16px] flex-col gap-[14px]">
            <View class="flex-row items-center">
              <Text class="flex-1 text-(--size-body) font-semibold text-ink">
                {editingId() ? t("workbench.editingAgent", { id: editingId() ?? "" }) : t("workbench.newAgent")}
              </Text>
              <If when={editingId()}>
                <Press
                  testID="agent-cancel-edit"
                  onPress={resetAgentForm}
                  class="h-[24px] px-[6px]"
                >
                  <Text class="text-(--size-caption) text-muted-foreground">{t("workbench.cancelEdit")}</Text>
                </Press>
              </If>
            </View>
            <Labeled label={t("workbench.name")}>
              <Input
                testID="agent-name-input"
                accessibilityLabel={t("workbench.name")}
                value={agentName()}
                onChange={(event) => agentName.set(event.value)}
                placeholder="Claude Code"
                class={fieldClass}
              />
            </Labeled>
            <Labeled label={t("workbench.executable")}>
              <Input
                testID="agent-executable-input"
                accessibilityLabel={t("workbench.executable")}
                value={agentExecutable()}
                onChange={(event) => agentExecutable.set(event.value)}
                placeholder="/usr/local/bin/claude-agent-acp"
                autoCapitalize="none"
                autoCorrect={false}
                class={fieldClass}
              />
            </Labeled>
            <Labeled label={t("workbench.args")}>
              <Textarea
                testID="agent-args-input"
                accessibilityLabel={t("workbench.args")}
                value={agentArgs()}
                onChange={(event) => agentArgs.set(event.value)}
                placeholder={"--acp"}
                submitBehavior="newline"
                class={`${areaClass} min-h-[64px] max-h-[112px]`}
              />
            </Labeled>
            <Labeled label={t("workbench.model")}>
              <Input
                testID="agent-model-input"
                accessibilityLabel={t("workbench.model")}
                value={agentModel()}
                onChange={(event) => agentModel.set(event.value)}
                placeholder="claude-sonnet-5-6"
                autoCapitalize="none"
                autoCorrect={false}
                class={fieldClass}
              />
            </Labeled>
            <Labeled label={t("workbench.defaultProject")}>
              <View class="flex-row flex-wrap gap-[4px]">
                <Press
                  testID="agent-project-none"
                  onPress={() => agentProjectId.set(null)}
                  class={`h-[28px] px-[8px] rounded-(--radius-control) border ${
                    agentProjectId() === null ? "border-ring bg-surface" : "border-rule-soft"
                  }`}
                >
                  <Text class="text-(--size-label) text-muted-foreground">{t("workbench.noProject")}</Text>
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
            <Labeled label={t("workbench.permission")}>
              <Tabs value={agentMode()} onChange={({ value }) => agentMode.set(value as "ask" | "full_access")}>
                <TabsList role="radiogroup" variant="outline" size="sm" accessibilityLabel={t("workbench.permission")}>
                  <TabsTrigger value="ask" testID="agent-mode-ask">{t("workbench.permissionAsk")}</TabsTrigger>
                  <TabsTrigger value="full_access" testID="agent-mode-full_access" class="text-danger">
                    {t("workbench.permissionFull")}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </Labeled>
            <Press
              testID="agent-save"
              onPress={() => void saveAgent()}
              disabled={!agentName().trim() || !agentExecutable().trim()}
              class="h-[30px] px-[12px] self-start bg-ink"
            >
              <Text class="text-(--size-label) text-background font-medium">
                {editingId() ? t("workbench.saveAgent") : t("workbench.addAgent")}
              </Text>
            </Press>
          </View>
        </View>
      </If>

    </View>
  );
}
