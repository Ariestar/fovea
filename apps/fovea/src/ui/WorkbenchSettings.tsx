import { Scroll, effect, untracked, signal, Text, View } from "nsh";
import { Badge, Glyph, IconButton, Press } from "./atoms";
import { areaClass, fieldClass, Labeled } from "./dialogParts";
import type { PermissionMode } from "../transport";
import type { AgentInfo } from "../model";
import type { AgentIntegrations, AgentModelConfig, AgentProbe, DetectedAgent, FoveaStore } from "../store";
import { t } from "nsh/i18n";
import { agentCapabilityLedger, capabilityStatusLabel } from "./agentCapabilityLedger";
import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger, Input, Tabs, TabsList, TabsTrigger, Textarea } from "nsh-ui";
import { animateLayout } from "./motion";
import { SectionGroup } from "./system";

type Section = "projects" | "agents";

function ProbedRow(props: {
  testID: string;
  ok: boolean;
  detail: string;
  tone: "ok" | "danger";
}) {
  return (
    <View class="min-h-8 flex-row items-center gap-2 border-t border-rule-soft pt-2">
      <Badge text={props.ok ? t("common.available") : t("common.unavailable")} tone={props.tone} />
      <Text
        testID={props.testID}
        class="flex-1 min-w-0 font-mono text-(--size-caption) text-subtle"
        style={{ numberOfLines: 1 }}
      >
        {props.detail}
      </Text>
    </View>
  );
}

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
  const expanded = signal(false);
  const query = signal("");
  const ledger = () => agentCapabilityLedger({
    agent: props.agent(), probe: props.probe(), config: props.modelConfig(),
    commands: props.commands(), integrations: props.integrations(), online: props.online,
  });
  const resources = () => {
    const data = props.integrations();
    const filter = query().trim().toLowerCase();
    return [
      ...(data?.mcpServers ?? []).map(name => ({ name, kind: "MCP" })),
      ...(data?.skills ?? []).map(name => ({ name, kind: "Skill" })),
      ...props.commands().map(({ name }) => ({ name: "/" + name, kind: t("workbench.ledger.commands") })),
    ].filter(({ name, kind }) => (name + " " + kind).toLowerCase().includes(filter));
  };
  return (
    <View
      testID={`agent-row-${props.agent().id}`}
      class={`flex-col gap-1 border-b border-rule-soft last:border-b-0 px-4 py-3 ${
        props.active() ? "bg-selection" : ""
      }`}
    >
      <View class="flex-row flex-wrap items-center gap-2">
        <View class={`w-9 h-9 shrink-0 items-center justify-center rounded-(--radius-control) border ${
          props.active() ? "border-selection-border bg-selection" : "border-rule-soft bg-surface"
        }`}>
          <Glyph mark="agent" class={props.active() ? "text-primary" : "text-muted-foreground"} />
        </View>
        <Press
          row
          onPress={props.onEdit}
          label={`${t("common.edit")} · ${props.agent().name}`}
          class="flex-1 min-w-[144px] min-h-10 justify-start gap-0 rounded-(--radius-control) px-2"
        >
          <View class="flex-col flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 min-w-0">
              <Text class="min-w-0 text-(--size-body) font-semibold text-ink" style={{ numberOfLines: 1 }}>
                {props.agent().name}
              </Text>
              <If when={props.agent().permissionMode === "full_access"}>
                <Badge text={t("workbench.permissionFull")} tone="danger" />
              </If>
            </View>
            <Text class="text-(--size-caption) text-muted-foreground" style={{ numberOfLines: 1 }}>
              {[props.agent().model, props.projectName()].filter(Boolean).join(" · ")}
            </Text>
          </View>
        </Press>
        <Press
          testID={`agent-probe-${props.agent().id}`}
          onPress={props.onProbe}
          disabled={props.probing()}
          label={t("workbench.checkAgent", { name: props.agent().name })}
          variant="outline"
          size="xs"
          class="shrink-0"
        >
          <Text class="text-(--size-caption) text-ink">
            {props.probing() ? t("workbench.probing") : t("workbench.probe")}
          </Text>
        </Press>
        <IconButton mark=">_" disabled={!props.agent().interactive} testID={`agent-tui-${props.agent().id}`} onPress={props.onTui} label={t("workbench.openTui")} />
        <IconButton mark="trash" testID={`agent-delete-${props.agent().id}`} onPress={props.onDelete}
          label={t("workbench.deleteAgent", { name: props.agent().name })} />
      </View>
      <If when={props.probe()}>
        <ProbedRow
          testID={`agent-probe-result-${props.agent().id}`}
          ok={props.probe()?.ok === true}
          tone={props.probe()?.ok ? "ok" : "danger"}
          detail={props.probe()?.version ?? props.probe()?.detail ?? props.probe()?.executable ?? ""}
        />
      </If>
      <Accordion value={expanded() ? ["details"] : []} onChange={({ value }) => expanded.set(value.includes("details"))}>
        <AccordionItem value="details" class="border-b-0">
          <AccordionTrigger testID={`agent-details-${props.agent().id}`} class="min-h-8 py-1 px-2 items-center" accessibilityLabel={t("agent.details")}>
            <View class="flex-1 min-w-0 flex-row items-center gap-2">
              <Text class="text-(--size-caption) font-medium text-ink">{ledger()[0].label}</Text>
              <Text class="flex-1 text-(--size-caption) text-muted-foreground" style={{numberOfLines: 1}}>
                {props.integrations()?.detail ?? ""}
              </Text>
            </View>
          </AccordionTrigger>
          <AccordionPanel class="px-2 pb-1 pt-2">
            <View testID={`agent-ledger-${props.agent().id}`} class="gap-2">
              <View class="flex-col">
                <Each of={ledger()} key={(entry) => entry.id}>
                  {(entry) => (
                    <View testID={`agent-ledger-${props.agent().id}-${entry().id}`} class="min-h-8 flex-row flex-wrap items-center gap-2 border-b border-rule-soft py-1.5 last:border-b-0">
                      <Text class="w-24 shrink-0 text-(--size-caption) font-medium text-ink">{entry().label}</Text>
                      <Text class="flex-1 min-w-[112px] text-(--size-caption) text-muted-foreground">{entry().detail}</Text>
                      <Badge text={capabilityStatusLabel(entry().status)} />
                    </View>
                  )}
                </Each>
              </View>
              <Input testID={`agent-resource-search-${props.agent().id}`} size="sm" class="w-full"
                value={query()} onChange={({value}) => query.set(value)}
                placeholder={t("agent.searchResources")} accessibilityLabel={t("agent.searchResources")} />
              <Scroll class="max-h-44">
                <View class="flex-col">
                  <Each of={resources()} key={(item) => item.kind + ":" + item.name}>
                    {(item) => <View class="min-h-8 flex-row items-center gap-2 border-b border-rule-soft py-1.5 last:border-b-0">
                      <Text class="flex-1 min-w-0 text-(--size-label) text-ink" style={{ numberOfLines: 1 }}>{item().name}</Text>
                      <Text class="text-(--size-caption) text-muted-foreground">{item().kind}</Text>
                    </View>}
                  </Each>
                </View>
              </Scroll>
            </View>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </View>
  );
}

export function WorkbenchSettings(props: { store: FoveaStore }) {
  const store = props.store;
  const section = signal<Section>("projects");
  const formOpen = signal(false);
  const projectOpen = signal(false);
  const projectName = signal("");
  const projectPath = signal("");
  const probingId = signal<string | null>(null);
  const probingProject = signal<string | null>(null);
  if (store.connection() === "online" && store.detectedAgents().length === 0) {
    void store.discoverAgents();
  }
  effect(() => {
    if (store.connection() !== "online") return;
    const loaded = untracked(() => store.agentIntegrations());
    for (const agent of store.agents()) {
      if (!(agent.id in loaded)) untracked(() => void store.loadAgentIntegrations(agent.id));
    }
  });

  const editingId = signal<string | null>(null);
  const agentName = signal("");
  const agentExecutable = signal("");
  const agentArgs = signal("");
  const agentModel = signal("");
  const agentProjectId = signal<string | null>(null);
  const agentMode = signal<PermissionMode | undefined>("ask");

  const resetAgentForm = () => {
    formOpen.set(false);
    editingId.set(null);
    agentName.set("");
    agentExecutable.set("");
    agentArgs.set("");
    agentModel.set("");
    agentProjectId.set(store.projects()[0]?.id ?? null);
    agentMode.set("ask");
  };
  const editAgent = (agent: AgentInfo) => {
    animateLayout();
    formOpen.set(true);
    editingId.set(agent.id);
    agentName.set(agent.name);
    agentExecutable.set(agent.executable ?? "");
    agentArgs.set((agent.args ?? []).join("\n"));
    agentModel.set(agent.model ?? "");
    agentProjectId.set(agent.projectId ?? null);
    agentMode.set(agent.permissionMode);
  };
  const addProject = async () => {
    const created = await store.createProject(projectName(), projectPath());
    if (created) {
      animateLayout();
      projectOpen.set(false);
      projectName.set("");
      projectPath.set("");
    }
  };
  const saveAgent = async () => {
    const permissionMode = agentMode();
    if (!permissionMode) return;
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
      permissionMode,
    });
    if (saved) { animateLayout(); resetAgentForm(); }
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
    await Promise.all([store.probeAgent(agentId), store.loadAgentIntegrations(agentId)]);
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
    <View class="flex-col gap-6">
      <View class="flex-row flex-wrap items-center gap-2">
        <Tabs value={section()} onChange={({ value }) => section.set(value as "projects" | "agents")}>
          <TabsList variant="line" accessibilityLabel={t("settings.nav.workspace")} class="self-start">
            <TabsTrigger value="projects" testID="workbench-tab-projects" count={String(store.projects().length)}>
              {t("workbench.projectSection")}
            </TabsTrigger>
            <TabsTrigger value="agents" testID="workbench-tab-agents" count={String(store.agents().length)}>
              {t("workbench.agentSection")}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <View class="flex-1" />
        <If when={section() === "projects"} else={
          <If when={!formOpen()}>
            <Press variant="outline" testID="agent-new-toggle" label={t("workbench.newAgent")}
              onPress={() => { animateLayout(); resetAgentForm(); formOpen.set(true); }}>
              <Glyph mark="＋" /><Text class="text-(--size-label) text-ink">{t("workbench.newAgent")}</Text>
            </Press>
          </If>
        }>
          <Press testID="project-new-toggle" variant="outline" expanded={projectOpen()} disclosure
            label={projectOpen() ? t("common.cancel") : t("workbench.addProject")}
            onPress={() => { animateLayout(); projectOpen.set(!projectOpen()); }}>
            <Glyph mark={projectOpen() ? "×" : "＋"} />
            <Text class="text-(--size-label) text-ink">{projectOpen() ? t("common.cancel") : t("workbench.addProject")}</Text>
          </Press>
        </If>
      </View>

      <If when={store.notice()}>
        <View class="flex-row items-start gap-2 rounded-(--radius-control) bg-surface px-3 py-2">
          <Glyph mark="bell" />
          <Text class="flex-1 text-(--size-caption) leading-relaxed text-ink" style={{ numberOfLines: 3 }}>
            {store.notice() ?? ""}
          </Text>
        </View>
      </If>

      <If when={section() === "projects"}>
        <View class="flex-col gap-6">
          <If when={projectOpen()}>
            <SectionGroup title={t("workbench.addProject")}>
              <View class="flex-row flex-wrap items-end gap-3 p-4">
                <View class="flex-1 min-w-[160px]">
                  <Labeled label={t("workbench.name")}>
                    <Input
                      testID="project-name-input" autoFocus
                      accessibilityLabel={t("workbench.name")}
                      value={projectName()}
                      onChange={(event) => projectName.set(event.value)}
                      placeholder={t("workbench.projectNamePlaceholder")}
                      class={fieldClass}
                    />
                  </Labeled>
                </View>
                <View class="flex-[2] min-w-[220px]">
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
                </View>
                <Press
                  variant="primary"
                  testID="project-add"
                  onPress={() => void addProject()}
                  disabled={!projectName().trim() || !projectPath().trim()}
                  class="shrink-0"
                >
                  <Text class="text-(--size-label) font-medium">
                    {t("workbench.addProject")}
                  </Text>
                </Press>
              </View>
            </SectionGroup>
          </If>
          <SectionGroup>
            <Each of={store.projects()} key={(project) => project.id}>
              {(project) => (
                <View
                  testID={`project-row-${project().id}`}
                  class="flex-col gap-2 border-b border-rule-soft px-4 py-3 last:border-b-0"
                >
                  <View class="flex-row items-center gap-3">
                    <View class="w-9 h-9 shrink-0 items-center justify-center rounded-(--radius-control) border border-rule-soft bg-surface">
                      <Glyph mark="folder" class="text-muted-foreground" />
                    </View>
                    <View class="flex-col flex-1 min-w-0 gap-0.5">
                      <Text class="text-(--size-body) font-medium text-ink" style={{ numberOfLines: 1 }}>
                        {project().name}
                      </Text>
                      <Text class="font-mono text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                        {project().path}
                      </Text>
                    </View>
                    <Press
                      testID={`project-probe-${project().id}`}
                      onPress={() => void probeProject(project().id)}
                      disabled={probingProject() === project().id}
                      label={t("workbench.checkProject", { name: project().name })}
                      variant="outline"
                      size="xs"
                      class="shrink-0"
                    >
                      <Text class="text-(--size-caption) text-ink">
                        {probingProject() === project().id ? t("workbench.probing") : t("workbench.probe")}
                      </Text>
                    </Press>
                    <IconButton
                      small
                      testID={`project-delete-${project().id}`}
                      mark="trash"
                      label={t("workbench.deleteProject", { name: project().name })}
                      onPress={() => void store.deleteProject(project().id)}
                    />
                  </View>
                  <If when={store.projectProbes()[project().id]}>
                    <ProbedRow
                      testID={`project-probe-result-${project().id}`}
                      ok={store.projectProbes()[project().id]?.ok === true}
                      tone={store.projectProbes()[project().id]?.ok ? "ok" : "danger"}
                      detail={
                        store.projectProbes()[project().id]?.ok
                          ? store.projectProbes()[project().id]?.path ?? ""
                          : store.projectProbes()[project().id]?.detail ?? ""
                      }
                    />
                  </If>
                </View>
              )}
            </Each>
            <If when={store.projects().length === 0}>
              <View class="px-4 py-4">
                <Text class="text-(--size-caption) text-subtle">{t("workbench.noProjects")}</Text>
              </View>
            </If>
          </SectionGroup>


        </View>
      </If>

      <If when={section() === "agents"}>
        <View class="flex-col gap-6">
          <If when={formOpen()}>
            <View class="flex-col overflow-hidden rounded-(--radius-panel) border border-rule-soft bg-card">
              <View class="flex-row items-center gap-3 border-b border-rule-soft px-4 py-3">
                <Glyph mark={editingId() ? "pencil" : "＋"} class="text-primary" />
                <Text class="flex-1 text-(--size-body) font-semibold text-ink">
                  {editingId() ? t("workbench.editingAgent", { id: editingId() ?? "" }) : t("workbench.newAgent")}
                </Text>
                <Press
                    testID="agent-cancel-edit"
                    onPress={() => { animateLayout(); resetAgentForm(); }}
                    variant="ghost"
                    size="xs"
                    label={t("workbench.cancelEdit")}
                  >
                    <Text class="text-(--size-caption) text-muted-foreground">{t("workbench.cancelEdit")}</Text>
                </Press>
              </View>
              <View class="flex-col gap-4 p-4">
                <View class="flex-row flex-wrap gap-3">
                  <View class="flex-1 min-w-[180px]">
                    <Labeled label={t("workbench.name")}>
                      <Input
                        testID="agent-name-input" autoFocus
                        accessibilityLabel={t("workbench.name")}
                        value={agentName()}
                        onChange={(event) => agentName.set(event.value)}
                        placeholder="Claude Code"
                        class={fieldClass}
                      />
                    </Labeled>
                  </View>
                  <View class="flex-1 min-w-[180px]">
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
                  </View>
                </View>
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
                    class={`${areaClass} min-h-20 max-h-28`}
                  />
                </Labeled>
                <View class="flex-row flex-wrap gap-6">
                  <View class="flex-1 min-w-[220px]">
                    <Labeled label={t("workbench.defaultProject")}>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Press
                          testID="agent-project-none"
                          onPress={() => agentProjectId.set(null)}
                          variant={agentProjectId() === null ? "secondary" : "ghost"}
                          size="xs"
                          class="shrink-0"
                        >
                          <Text class={`text-(--size-label) ${agentProjectId() === null ? "text-ink" : "text-muted-foreground"}`}>
                            {t("workbench.noProject")}
                          </Text>
                        </Press>
                        <Each of={store.projects()} key={(project) => project.id}>
                          {(project, index) => (
                            <Press
                              testID={`agent-project-option-${index()}`}
                              onPress={() => agentProjectId.set(project().id)}
                              variant={agentProjectId() === project().id ? "secondary" : "ghost"}
                              size="xs"
                              class="shrink-0"
                            >
                              <Text class={`text-(--size-label) ${agentProjectId() === project().id ? "text-ink" : "text-muted-foreground"}`}>
                                {project().name}
                              </Text>
                            </Press>
                          )}
                        </Each>
                      </View>
                    </Labeled>
                  </View>
                  <View class="flex-1 min-w-[220px]">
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
                  </View>
                </View>
                <View class="flex-row items-center justify-end gap-2 border-t border-rule-soft pt-3">
                  <Press
                    variant="primary"
                    testID="agent-save"
                    onPress={() => void saveAgent()}
                    disabled={!agentMode() || !agentName().trim() || !agentExecutable().trim()}
                    class="shrink-0"
                  >
                    <Text class="text-(--size-label) font-medium">
                      {editingId() ? t("workbench.saveAgent") : t("workbench.addAgent")}
                    </Text>
                  </Press>
                </View>
              </View>
            </View>
          </If>

          <If when={store.agents().length > 0} else={
            <View class="flex-col">
              <Text class="text-(--size-caption) text-subtle">{t("workbench.noAgents")}</Text>
            </View>
          }>
            <SectionGroup>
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
            </SectionGroup>
          </If>

          <SectionGroup
            testID="detected-agents"
            title={t("workbench.detected")}
            action={
              <Press
                testID="detected-agents-refresh"
                label={t("workbench.redetect")}
                variant="ghost"
                size="xs"
                onPress={() => {
                  store.detectedAgents.set([]);
                  void store.discoverAgents();
                }}
              >
                <Text class="text-(--size-caption) text-muted-foreground">{t("common.refresh")}</Text>
              </Press>
            }
          >
            <If when={store.detectingAgents()}>
              <View class="px-4 py-3">
                <Text class="text-(--size-caption) text-subtle">{t("workbench.detecting")}</Text>
              </View>
            </If>
            <If when={!store.detectingAgents() && store.detectedAgents().length === 0}>
              <View class="px-4 py-3">
                <Text class="text-(--size-caption) text-subtle">{t("workbench.noAdapter")}</Text>
              </View>
            </If>
            <Each of={store.detectedAgents()} key={(item) => item.id}>
              {(item) => (
                <View
                  testID={`detected-agent-${item().id}`}
                  class="min-h-14 flex-row items-center gap-3 border-b border-rule-soft px-4 py-2.5 last:border-b-0"
                >
                  <View class="w-9 h-9 shrink-0 items-center justify-center rounded-(--radius-control) border border-rule-soft bg-surface">
                    <Glyph mark="agent" class="text-muted-foreground" />
                  </View>
                  <View class="flex-1 min-w-0 flex-col gap-0.5">
                    <Text class="text-(--size-label) font-medium text-ink" style={{ numberOfLines: 1 }}>
                      {item().name}
                    </Text>
                    <Text class="font-mono text-(--size-caption) text-subtle" style={{ numberOfLines: 1 }}>
                      {item().executable}
                    </Text>
                  </View>
                  <If
                    when={store.agents().some((agent) => agent.executable === item().executable)}
                    else={
                      <Press
                        variant="outline"
                        size="xs"
                        testID={`detected-agent-add-${item().id}`}
                        label={`${t("common.add")} · ${item().name}`}
                        onPress={() => void addDetected(item())}
                      >
                        <Text class="text-(--size-caption) font-medium">{t("common.add")}</Text>
                      </Press>
                    }
                  >
                    <Badge text={t("workbench.added")} tone="ok" />
                  </If>
                </View>
              )}
            </Each>
          </SectionGroup>

        </View>
      </If>
    </View>
  );
}
