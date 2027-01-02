import type { MoorageThreadSkills } from "@t3tools/contracts/moorageSkills";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  filterSlashMenuItems,
  getProviderSlashCommandsForSlashMenu,
  mergeMoorageSkillsIntoProviderSkills,
  offersShortDelegate,
  resolveProviderSkillSourceKind,
  setSlashMenuCommandsShown,
} from "./moorageProviderSkills.ts";
import { buildSlashCommandRows } from "./slashCommandSettings.ts";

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
  const items = [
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

  it("leaves `/d ` to a person's own command, and turns it off with `/delegate`", () => {
    const own = { ...provider, slashCommands: [{ name: "D" }] };
    expect(offersShortDelegate({}, null, null)).toBe(true);
    expect(offersShortDelegate({}, provider, "/workspace/project-a")).toBe(true);
    expect(offersShortDelegate({}, own, null)).toBe(false);
    expect(offersShortDelegate({}, own, "/workspace/project-a")).toBe(true);
    const ownSkill = { name: "d", path: "/d/SKILL.md", enabled: true };
    expect(offersShortDelegate({}, { ...provider, skills: [ownSkill] }, null)).toBe(false);
    const off = setSlashMenuCommandsShown({}, ["delegate"], false);
    expect(offersShortDelegate(off, provider, null)).toBe(false);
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
  const keys = (rows: ReadonlyArray<{ readonly key: string }>) => rows.map((row) => row.key);

  it("gives every name one row, also changed names no provider reports", () => {
    const rows = buildSlashCommandRows(
      {
        providers: [
          // Listed as a command until its folder is scanned, then as a synced skill.
          listing("claudeAgent", ["docx"], []),
          listing("claudeAgent", ["review"], ["anthropic-skills:docx"]),
          listing("codex", ["btw"], ["review", "imagegen"]),
        ],
        managedSkills: [],
      },
      { deploy: false, btw: true },
      mSource,
    );
    expect(keys(rows.commands)).toEqual(["deploy", "review"]);
    expect(keys(rows.skills)).toEqual(["docx", "imagegen"]);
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
