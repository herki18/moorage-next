import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });

  it("deduplicates staged Moorage worktree and cache symlinks without false shadowing warnings", () => {
    const listed = listAgentTools({
      settings,
      projectId,
      overrides: undefined,
      providers: [
        provider(codex, [
          {
            name: "commit-discipline",
            path: "/state/userdata/moorage/skills/bundles/abc123/SKILL.md",
            enabled: true,
          },
          {
            name: "demo-app-audit",
            path: "/repo/worktree/.agents/skills/moorage-demo-app-audit/SKILL.md",
            enabled: true,
          },
          {
            name: "release-check",
            path: "/repo/worktree/.agents/skills/release-check/SKILL.md",
            enabled: true,
          },
        ]),
      ],
      moorageSkills: {
        project: "skills-demo-app",
        product: "demo-suite",
        setDigest: "digest-1",
        brokenPins: [],
        skills: [
          {
            name: "commit-discipline",
            description: "Shared commit helper",
            scope: { kind: "shared" },
            effectiveRev: 1,
            headRev: 1,
            digest: "abc123",
            mode: "listed",
            stalePin: false,
            hasScripts: true,
            sourceTarget: { kind: "everywhere" },
          },
          {
            name: "demo-app-audit",
            description: "Project audit",
            scope: { kind: "project", slug: "skills-demo-app" },
            effectiveRev: 1,
            headRev: 1,
            digest: "def456",
            mode: "listed",
            stalePin: false,
            hasScripts: true,
            sourceTarget: { kind: "project", slug: "skills-demo-app" },
          },
          {
            name: "release-check",
            description: "Product release check",
            scope: { kind: "product", slug: "demo-suite" },
            effectiveRev: 1,
            headRev: 2,
            digest: "ghi789",
            mode: "listed",
            stalePin: true,
            hasScripts: false,
            sourceTarget: { kind: "project", slug: "skills-demo-app" },
          },
        ],
      },
    });

    expect(listed.skills.map((entry) => entry.name)).toEqual([
      "moorage:commit-discipline",
      "moorage:demo-app-audit",
      "moorage:release-check",
      "release-check",
    ]);
    expect(
      listed.skills.filter((entry) => entry.shadowWarning !== undefined).map((entry) => entry.name),
    ).toEqual(["moorage:release-check", "release-check"]);
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });
});
