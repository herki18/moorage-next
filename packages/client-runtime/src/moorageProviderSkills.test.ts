import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MoorageThreadSkills } from "@t3tools/contracts/moorageSkills";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentServerConfig } from "./connection/presentation.ts";
import {
  filterSlashMenuItems,
  getProviderSlashCommandsForSlashMenu,
  mergeMoorageSkillsIntoProviderSkills,
  resolveProviderSkillSourceKind,
  setSlashMenuCommandsShown,
  withoutDisabledSkills,
} from "./moorageProviderSkills.ts";
import {
  agentSkillSwitch,
  buildSlashCommandRows,
  type SlashCommandEnvironment,
  writeAgentSkill,
} from "./slashCommandSettings.ts";

const provider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [{ name: "global" }],
  skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
  workspaceSnapshots: [
    {
      cwd: "/workspace/project-a",
      checkedAt: "2026-01-01T00:01:00.000Z",
      slashCommands: [{ name: "project" }],
      skills: [{ name: "project", path: "/workspace/project-a/SKILL.md", enabled: true }],
    },
  ],
} satisfies ServerProvider;

describe("getProviderSlashCommandsForSlashMenu", () => {
  it("lists a synced skill and the model picker once", () => {
    const names = (slashCommands: ReadonlyArray<string>) =>
      getProviderSlashCommandsForSlashMenu(
        slashCommands.map((name) => ({ name })),
        ["docx", "deep-research"].map((name) => ({
          name: `anthropic-skills:${name}`,
          path: `/synced/${name}/SKILL.md`,
          enabled: true,
        })),
        ProviderDriverKind.make("claudeAgent"),
      ).map((command) => command.name);

    // Claude keeps the prefix when a different command already has the short name.
    expect(names(["model", "docx", "deep-research", "anthropic-skills:deep-research"])).toEqual([
      "deep-research",
    ]);
  });
});

describe("slash menu visibility", () => {
  const items: Parameters<typeof filterSlashMenuItems>[0] = [
    { command: "side" },
    { command: "btw" },
    { command: { name: "PDF" } },
    { skill: { name: "review", path: "/review/SKILL.md", enabled: true } },
  ];
  const names = (overrides: Record<string, boolean>, query = "") =>
    filterSlashMenuItems(items, overrides, query).map((item) =>
      "skill" in item && item.skill
        ? item.skill.name
        : typeof item.command === "object"
          ? item.command.name
          : item.command,
    );

  it("hides turned-off commands and skills until their whole name is typed", () => {
    const hidden = setSlashMenuCommandsShown({}, ["pdf", "Review"], false);
    expect(names(hidden)).toEqual(["side"]);
    expect(names(hidden, "pd")).toEqual(["side"]);
    expect(names(hidden, "pdf")).toEqual(["side", "PDF"]);
    expect(names(hidden, "skill:review")).toEqual(["side", "review"]);
  });

  it("stores only differences from the default", () => {
    const shown = setSlashMenuCommandsShown({}, ["btw"], true);
    expect(names(shown)).toEqual(["side", "btw", "PDF", "review"]);
    expect(setSlashMenuCommandsShown(shown, ["btw"], false)).toEqual({});
  });
});

describe("buildSlashCommandRows", () => {
  const listing = (
    driver: string,
    commands: ReadonlyArray<string>,
    skills: ReadonlyArray<string>,
  ): ServerProvider => ({
    ...provider,
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    slashCommands: commands.map((name) => ({ name })),
    skills: skills.map((name) => ({ name, path: `/${name}/SKILL.md`, enabled: true })),
    workspaceSnapshots: [],
  });
  const environment = (
    label: string,
    providers: ReadonlyArray<ServerProvider>,
    disabledSkills: ReadonlyArray<string> = [],
  ): SlashCommandEnvironment => ({
    environmentId: EnvironmentId.make(label),
    label,
    providers,
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, disabledSkills },
    } as EnvironmentServerConfig,
    canWrite: true,
  });
  const keys = (rows: ReadonlyArray<{ readonly key: string }>) => rows.map((row) => row.key);

  it("gives every name one row, also changed names no provider reports", () => {
    const rows = buildSlashCommandRows(
      {
        environments: [
          environment("laptop", [
            // Listed as a command until its folder is scanned, then as a synced skill.
            listing("claudeAgent", ["docx"], []),
            listing("claudeAgent", ["review"], ["anthropic-skills:docx"]),
            listing("codex", ["btw"], ["review", "imagegen"]),
          ]),
        ],
        managedSkills: [],
      },
      { deploy: false, btw: true },
      mSource,
    );
    expect(keys(rows.commands)).toEqual(["deploy", "review"]);
    expect(keys(rows.skills)).toEqual(["docx", "imagegen"]);
  });

  it("switches a skill off for agents wherever they have it", () => {
    const environments = [
      environment(
        "laptop",
        [
          listing("claudeAgent", [], ["anthropic-skills:docx"]),
          listing("codex", [], ["docx"]),
          listing("pi", [], ["docx", "notes"]),
          // Claude's built-in skills are in no folder: it only marks the command.
          {
            ...listing("claudeAgent", [], []),
            slashCommands: [{ name: "compact" }, { name: "dataviz", agentSkill: true }],
            skills: [
              { name: "house-style", path: "/h/SKILL.md", enabled: true, userInvocable: false },
            ],
          },
        ],
        ["Old"],
      ),
      environment("server", [listing("codex", [], ["docx"])], ["docx"]),
    ];
    const { commands, skills } = buildSlashCommandRows(
      { environments, managedSkills: [] },
      {},
      mSource,
    );
    expect(commands.map((row) => [row.key, agentSkillSwitch(row, mSource)?.value])).toEqual([
      ["compact", undefined],
      ["dataviz", true],
    ]);
    const [docx, houseStyle, notes, old] = skills.map((row) => agentSkillSwitch(row, mSource));
    // Nothing turns a skill off for Pi, and one that no agent reports can still be turned on again.
    expect(keys(skills)).toEqual(["docx", "house-style", "notes", "old"]);
    // Only agents start it, so it is in no menu and has only this switch.
    expect(skills.map((row) => row.inMenu)).toEqual([true, false, true, true]);
    expect(houseStyle).toMatchObject({ value: true });
    expect(docx).toMatchObject({ mixed: true, offEverywhere: false });
    expect(docx!.writes(false).map(({ label, names }) => [label, names])).toEqual([
      ["laptop", ["anthropic-skills:docx", "docx"]],
    ]);
    expect(notes).toBeNull();
    expect(old).toMatchObject({ value: false, offEverywhere: true });
  });

  it("builds a change on the last saved one until the settings show it", async () => {
    const sent: Array<ReadonlyArray<string>> = [];
    const save = (saves: boolean) => async (disabledSkills: ReadonlyArray<string>) => {
      sent.push(disabledSkills);
      return saves ? AsyncResult.success(null) : AsyncResult.failure(Cause.fail("offline"));
    };
    const skill = (key: string, disabledSkills: ReadonlyArray<string>) => ({
      environmentId: EnvironmentId.make("lagging"),
      label: "lagging",
      key,
      names: [key],
      disabledSkills,
    });
    const shown: ReadonlyArray<string> = [];
    await Promise.all([
      writeAgentSkill(skill("pdf", shown), false, save(true)),
      writeAgentSkill(skill("docx", shown), false, save(true)),
    ]);
    await writeAgentSkill(skill("xlsx", shown), false, save(false));
    await writeAgentSkill(skill("pptx", shown), false, save(true));
    // Another device turned everything on again.
    await writeAgentSkill(skill("pdf", []), false, save(true));
    expect(sent).toEqual([
      ["pdf"],
      ["pdf", "docx"],
      ["pdf", "docx", "xlsx"],
      ["pdf", "docx", "pptx"],
      ["pdf"],
    ]);
  });
});

describe("withoutDisabledSkills", () => {
  const listed = {
    skills: ["anthropic-skills:docx", "notes"].map((name) => ({ name })),
    slashCommands: [{ name: "docx" }, { name: "compact" }],
  };
  const names = (driver: string) => {
    const { skills, slashCommands } = withoutDisabledSkills(
      listed,
      ProviderDriverKind.make(driver),
      ["anthropic-skills:docx"],
    );
    return [...skills, ...slashCommands].map(({ name }) => name);
  };

  it("leaves a skill and its command out for an agent that refuses it", () => {
    expect(names("claudeAgent")).toEqual(["notes", "compact"]);
    expect(names("pi")).toEqual(["anthropic-skills:docx", "notes", "docx", "compact"]);
  });
});

describe("mergeMoorageSkillsIntoProviderSkills", () => {
  const managed = {
    skills: [
      {
        name: "deploy",
        description: "Managed",
        scope: { kind: "shared" },
        mode: "listed",
        effectiveRev: 2,
        headRev: 2,
        stalePin: false,
        digest: "0".repeat(64),
        hasScripts: false,
        sourceTarget: { kind: "everywhere" },
      },
    ],
  } satisfies Pick<MoorageThreadSkills, "skills">;
  const skill = (name: string, path: string) => ({ name, path, enabled: true });

  it("keeps a person's own skills beside the managed ones, without the managed copies", () => {
    const own = [
      skill("deploy", "/home/me/.claude/skills/deploy/SKILL.md"),
      skill("moorage-deploy", "/home/me/.claude/skills/moorage-deploy/SKILL.md"),
      skill("notes", "/home/me/moorage/skills/notes/SKILL.md"),
    ];
    const merged = mergeMoorageSkillsIntoProviderSkills(
      [
        ...own,
        skill("deploy", "/work/repo/.agents/skills/moorage-deploy/SKILL.md"),
        skill("deploy", "/data/userdata/moorage/skills/bundles/d2c93fadff45f502/SKILL.md"),
        skill("deploy", "C:\\data\\moorage\\skills\\bundles\\a251c93fadff45f5-r\\SKILL.md"),
        skill("moorage:deploy", "/cache/plugin/skills/deploy/SKILL.md"),
      ],
      managed,
    );
    expect(merged.slice(1)).toEqual(own);
    expect(merged.map(resolveProviderSkillSourceKind)).toEqual([
      "moorage",
      "other",
      "other",
      "other",
    ]);
  });

  it("leaves a replaced skill, and its command, out of the menu of an agent that can hide it", () => {
    const own = [
      skill("Deploy", "/home/me/.claude/skills/deploy/SKILL.md"),
      skill("notes", "/home/me/notes/SKILL.md"),
    ];
    const replacing = { skills: managed.skills.map((entry) => ({ ...entry, replacesOwn: true })) };
    const names = (driver: string, from = own) => {
      const skills = mergeMoorageSkillsIntoProviderSkills(from, replacing, driver);
      const commands = getProviderSlashCommandsForSlashMenu(
        [{ name: "deploy" }],
        skills,
        ProviderDriverKind.make(driver),
      );
      return [...skills, ...commands].map(({ name }) => name);
    };
    expect(names("claudeAgent")).toEqual(["moorage:deploy", "notes"]);
    expect(names("codex")).toEqual(["moorage:deploy", "notes"]);
    expect(names("grok")).toEqual(["moorage:deploy", "Deploy", "notes"]);
    // A command that is no skill: only Claude refuses it too.
    expect(names("claudeAgent", [])).toEqual(["moorage:deploy"]);
    expect(names("codex", [])).toEqual(["moorage:deploy", "deploy"]);
  });
});
