import { t } from "nsh/i18n";
import type { AgentInfo } from "../model";
import type { AgentIntegrations, AgentModelConfig, AgentProbe } from "../store";

export type CapabilityStatus = "observed" | "declared" | "available" | "unverified" | "unsupported";

export interface CapabilityLedgerRow {
  id: "acp" | "models" | "options" | "modes" | "commands" | "skills" | "mcp" | "tui" | "account";
  label: string;
  status: CapabilityStatus;
  detail: string;
}

/**
 * A capability ledger built only from facts the daemon/ACP actually returned.
 * Account, login and quota are listed as unverified unless a backend exposes them.
 */
export function agentCapabilityLedger(input: {
  agent: AgentInfo;
  probe: AgentProbe | null;
  config: AgentModelConfig | null;
  commands: { name: string }[];
  integrations: AgentIntegrations | null;
  online: boolean;
}): CapabilityLedgerRow[] {
  const { agent, probe, config, commands, integrations, online } = input;
  const declaredSession = Boolean(config && (config.models.length > 0 || config.options.length > 0 || config.modes.length > 0)) || commands.length > 0;
  return [
    {
      id: "acp",
      label: t("workbench.ledger.acp"),
      status: online && declaredSession ? "observed" : probe?.ok ? "available" : "unverified",
      detail: online && declaredSession
        ? t("workbench.ledger.sessionDeclared")
        : probe?.ok
          ? (probe.version ?? t("common.available"))
          : (probe?.detail ?? t("workbench.ledger.notObserved")),
    },
    {
      id: "models",
      label: t("workbench.ledger.models"),
      status: config && config.models.length > 0 ? "declared" : "unverified",
      detail: config && config.models.length > 0
        ? t("workbench.ledger.countDeclared", { count: config.models.length })
        : t("workbench.ledger.notDeclared"),
    },
    {
      id: "options",
      label: t("workbench.ledger.options"),
      status: config && config.options.length > 0 ? "declared" : "unverified",
      detail: config && config.options.length > 0
        ? t("workbench.ledger.countDeclared", { count: config.options.length })
        : t("workbench.ledger.notDeclared"),
    },
    {
      id: "modes",
      label: t("workbench.ledger.modes"),
      status: config && config.modes.length > 0 ? "declared" : "unverified",
      detail: config && config.modes.length > 0
        ? t("workbench.ledger.countDeclared", { count: config.modes.length })
        : t("workbench.ledger.notDeclared"),
    },
    {
      id: "commands",
      label: t("workbench.ledger.commands"),
      status: commands.length > 0 ? "declared" : "unverified",
      detail: commands.length > 0
        ? t("workbench.ledger.countDeclared", { count: commands.length })
        : t("workbench.ledger.notDeclared"),
    },
    {
      id: "skills",
      label: t("workbench.ledger.skills"),
      status: integrations && !integrations.detail && integrations.adapter ? "observed" : "unverified",
      detail: !integrations
        ? t("workbench.ledger.integrationsPending")
        : (integrations.detail ??
          (!integrations.adapter
            ? t("workbench.ledger.integrationsUnsupported")
            : t("workbench.ledger.integrationsDetail", { mcp: integrations.mcpServers.length, skills: integrations.skills.length }))),
    },
    {
      id: "mcp",
      label: t("workbench.ledger.mcp"),
      status: integrations && !integrations.detail && integrations.adapter ? "observed" : "unverified",
      detail: !integrations
        ? t("workbench.ledger.integrationsPending")
        : (integrations.detail ??
          (!integrations.adapter
            ? t("workbench.ledger.integrationsUnsupported")
            : t("workbench.ledger.integrationsDetail", { mcp: integrations.mcpServers.length, skills: integrations.skills.length }))),
    },
    {
      id: "tui",
      label: t("workbench.ledger.tui"),
      status: agent.interactive ? "available" : "unsupported",
      detail: agent.interactive ? t("common.available") : t("workbench.ledger.unsupportedDetail"),
    },
    {
      id: "account",
      label: t("workbench.ledger.account"),
      status: "unverified",
      detail: t("workbench.ledger.accountDetail"),
    },
  ];
}

export function capabilityStatusLabel(status: CapabilityStatus): string {
  return t(`workbench.ledger.${status}` as const);
}
