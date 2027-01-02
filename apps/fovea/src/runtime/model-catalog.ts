import { signal } from "nsh";
import { parseAgentConfigOptions, parseAgentModes } from "../bridge";
import { parseModelChoices } from "../records";
import type { FoveaStore } from "../store";
import type { UiPrefs } from "../persistence";
import type { ModelChoice } from "../protocol";
import type { AgentModelConfig } from "../store/types";
import { messageOf } from "../store/parse";

type Catalog = { key: string; config?: AgentModelConfig; loading?: boolean; error?: string };

/** Discovery is scoped to the execution directory. Only favorites cross conversations. */
export class ModelCatalog {
  private readonly entries = signal<Record<string, Catalog>>({});
  private readonly stars = signal<UiPrefs["starredModels"]>([]);
  constructor(private readonly store: FoveaStore) {
    this.stars.set(store.prefs.starredModels);
  }

  private target(agentId: string) {
    const store = this.store;
    const conversationId = store.conversationId();
    return {
      workspaceId: store.workspaceId(), agentId,
      ...(conversationId ? { conversationId } : {
        projectId: store.draftProjectId(), worktreePath: store.draftWorktree()?.path,
      }),
    };
  }

  private key(agentId: string) {
    return JSON.stringify([this.target(agentId), this.store.conversation()?.workspaceGeneration, this.store.session]);
  }

  state(agentId: string) {
    const entry = this.entries()[agentId];
    return entry?.key === this.key(agentId) ? entry : null;
  }

  invalidate(agentId: string) {
    const next = { ...this.entries() };
    delete next[agentId];
    this.entries.set(next);
  }

  async load(agentId: string, refresh = false): Promise<void> {
    const client = this.store.client;
    const previous = this.state(agentId);
    if (!client || !agentId || previous?.loading || (!refresh && (previous?.config || this.store.agentModelConfig(agentId)?.models.length))) return;
    const key = this.key(agentId);
    const pending = { key, loading: true, config: previous?.config };
    this.entries.update((all) => ({ ...all, [agentId]: pending }));
    const publish = (result: Catalog) => {
      if (client !== this.store.client || this.entries()[agentId] !== pending) return;
      this.entries.update((all) => ({ ...all, [agentId]: result }));
    };
    try {
      const raw = await client.rpc<Record<string, unknown>>("agents.models", this.target(agentId));
      const models = parseModelChoices(raw.models);
      if (!models.ok) throw new Error(models.error);
      const options = parseAgentConfigOptions(raw.configs);
      if (typeof options === "string") throw new Error(options);
      const modes = parseAgentModes(raw.modes);
      if (typeof modes === "string") throw new Error(modes);
      if ((raw.current !== null && typeof raw.current !== "string") || (raw.mode !== null && typeof raw.mode !== "string")) throw new Error("Invalid agent model configuration");
      publish({ key, config: { models: models.value, options, modes, current: raw.current, mode: raw.mode } });
    } catch (error) {
      publish({ key, error: messageOf(error), config: previous?.config });
    }
  }

  favorites() {
    const workspace = this.store.workspaceId();
    const agents = this.store.agents();
    return this.stars().filter((star) => star.workspaceId === workspace && agents.some((agent) => agent.id === star.agentId));
  }

  removeFavorites(agentId: string) {
    const workspace = this.store.workspaceId();
    const next = this.stars().filter((item) => item.agentId !== agentId || item.workspaceId !== workspace);
    this.store.prefs.starredModels = next;
    this.stars.set(next);
  }

  toggle(agentId: string, choice: ModelChoice) {
    const workspaceId = this.store.workspaceId();
    if (!workspaceId) return;
    const all = this.stars();
    const filtered = all.filter((item) => item.workspaceId !== workspaceId || item.agentId !== agentId || item.value !== choice.value);
    if (filtered.length === all.length) filtered.push({ workspaceId, agentId, value: choice.value, name: choice.name });
    this.store.prefs.starredModels = filtered;
    this.stars.set(filtered);
    this.store.touch();
  }
}
