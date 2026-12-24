import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  type ResolvedMcpServer,
  type ThreadToolOverrides,
  mcpServerTransportSummary,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageResolvedSkill,
  MoorageResolvedSkillSet,
} from "@t3tools/contracts/moorageSkills";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
} from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import type {
  McpProviderSessionMoorageSkills,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    threadOverrides,
  );
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, server]) => ({ name, transport: server.transport }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) => !isT3McpServer(settings, name),
  );
  return agentTools(servers, effective.disabledSkills, agentServersOff);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
  moorageSkills?: McpProviderSessionMoorageSkills,
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const moorageSkillsDigest = moorageSkills?.setDigest;
  const fingerprint =
    servers.length === 0 &&
    disabledSkills.length === 0 &&
    disabledAgentMcpServers.length === 0 &&
    moorageSkillsDigest === undefined
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
          disabledAgentMcpServers,
          ...(moorageSkillsDigest === undefined ? {} : { moorageSkillsDigest }),
        });
  return {
    servers,
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    ...(moorageSkills === undefined ? {} : { moorageSkills }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

const moorageSkillSourceLabel = (skill: MoorageResolvedSkill): string => {
  switch (skill.scope.kind) {
    case "shared":
      return "moorage:shared";
    case "product":
      return `moorage:product:${skill.scope.slug}`;
    case "project":
      return `moorage:project:${skill.scope.slug}`;
  }
};

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans plus active Moorage managed skills when available; one a
 * provider's config already turns off is left out, since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
  /** Resolved Moorage managed skills for this project, when SkillStore is active. */
  readonly moorageSkills?: MoorageResolvedSkillSet | null | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const managedByLowerName = new Map<string, MoorageResolvedSkill>(
    (input.moorageSkills?.skills ?? []).map((skill) => [skill.name.toLowerCase(), skill]),
  );
  const skills = new Map<
    string,
    {
      name: string;
      description?: string;
      providers: ProviderInstanceId[];
      source?: string;
      version?: number;
      shadowWarning?: string;
    }
  >();
  const isStagedMooragePath = (pathValue: string | undefined): boolean => {
    if (!pathValue) return false;
    const normalized = pathValue.replaceAll("\\", "/").toLowerCase();
    return (
      normalized.includes("/.agents/skills/moorage-") || normalized.includes("/moorage/skills/")
    );
  };
  const stagedProvidersByManagedName = new Map<string, Set<ProviderInstanceId>>();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      // Merge staged Moorage plugin/worktree copies (including canonicalized symlink paths) into the managed entry.
      const stagedBare =
        key.startsWith("moorage:") || key.startsWith("moorage-")
          ? key.slice("moorage:".length)
          : isStagedMooragePath(skill.path)
            ? key
            : null;
      if (stagedBare !== null && managedByLowerName.has(stagedBare)) {
        const providersForManaged =
          stagedProvidersByManagedName.get(stagedBare) ?? new Set<ProviderInstanceId>();
        providersForManaged.add(provider.instanceId);
        stagedProvidersByManagedName.set(stagedBare, providersForManaged);
        continue;
      }
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  const activeProviderIds = input.providers
    .filter((provider) => provider.enabled !== false)
    .map((provider) => provider.instanceId);
  for (const managed of input.moorageSkills?.skills ?? []) {
    const bareLower = managed.name.toLowerCase();
    const canonicalName = `moorage:${managed.name}`;
    const canonicalKey = canonicalName.toLowerCase();
    const providers = [
      ...new Set([...activeProviderIds, ...(stagedProvidersByManagedName.get(bareLower) ?? [])]),
    ];
    const localShadow = skills.get(bareLower);
    let shadowWarning: string | undefined;
    if (localShadow !== undefined) {
      shadowWarning = `Local skill "${localShadow.name}" shares the bare name "${managed.name}"; invoke "${canonicalName}" to target the managed skill.`;
      localShadow.shadowWarning = `Shares bare name with Moorage managed skill "${canonicalName}".`;
    }
    skills.set(canonicalKey, {
      name: canonicalName,
      ...(managed.description ? { description: managed.description } : {}),
      providers,
      source: moorageSkillSourceLabel(managed),
      version: managed.effectiveRev,
      ...(shadowWarning === undefined ? {} : { shadowWarning }),
    });
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
