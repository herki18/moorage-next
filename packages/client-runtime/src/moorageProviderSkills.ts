import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MoorageResolvedSkill } from "@t3tools/contracts/moorageSkills";
import type {
  ServerProvider,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { canHideSkills, obeysDisabledSkills } from "@t3tools/shared/moorageSkillList";
import { mergeProjectDisabledSkills } from "@t3tools/shared/projectSettings";

import { getProviderClient } from "./providerClients.ts";
import * as ProviderSkills from "./providerSkills.ts";
import type { OwnSlashCommand } from "./slashCommandSettings.ts";

/**
 * Moorage Next's own part of the `$` and `/` menus, over T3 Code's `providerSkills.ts`. The package
 * hands this file out as `providerSkills`, so the apps get T3 Code's functions, and ours in place of
 * those with the same name, without another import.
 */
export * from "./providerSkills.ts";

export type ProviderSkillSourceKind = ProviderSkills.ProviderSkillSourceKind | "moorage";

const skillNameKey = ({ name }: { readonly name: string }) =>
  ProviderSkills.providerSkillSearchText(name.trim());

const normalizePathSeparators = (pathValue: string): string => pathValue.replaceAll("\\", "/");

/** Set on a managed skill whose agent no longer has its own one: the name that one's command has. */
interface ReplacingSkill {
  readonly inPlaceOf?: string | undefined;
}

/** Claude Code drops this prefix from a synced skill's command unless another command has the short name. */
const SYNCED_SKILL_PREFIX = "anthropic-skills:";

/**
 * T3 Code's list without a provider's own `/model`, since every client offers T3's, without the
 * commands of skills that a managed one replaces, and without a second name of a synced skill.
 */
export function getProviderSlashCommandsForSlashMenu(
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>,
  skills: ReadonlyArray<ServerProviderSkill & ReplacingSkill>,
  driver: ServerProvider["driver"],
  showSkillsInSlashMenu = true,
): ReadonlyArray<ServerProviderSlashCommand> {
  const hidden = new Set(["model", ...skills.flatMap(({ inPlaceOf }) => inPlaceOf ?? [])]);
  const listed = ProviderSkills.getProviderSlashCommandsForSlashMenu(
    slashCommands,
    skills,
    driver,
    showSkillsInSlashMenu,
  ).filter((command) => !hidden.has(skillNameKey(command)));
  if (showSkillsInSlashMenu && getProviderClient(driver)?.nativeCommandsShadowSkills) return listed;

  const skillNames = new Set(
    skills.filter(ProviderSkills.isProviderSkillUserInvocable).map(skillNameKey),
  );
  const commandNames = new Set(slashCommands.map(skillNameKey));
  return listed.filter((command) => {
    const syncedName = `${SYNCED_SKILL_PREFIX}${skillNameKey(command)}`;
    return !skillNames.has(syncedName) || commandNames.has(syncedName);
  });
}

type SlashMenuOverrides = Readonly<Record<string, boolean>>;

const SLASH_MENU_HIDDEN_BY_DEFAULT: ReadonlySet<string> = new Set([
  // Same as `/side`.
  "btw",
  // Claude's own descriptions call these removed, renamed or server-only.
  "agents",
  "extra-usage",
  "__remote-workflow",
  "workflow-launch-exec",
  // T3 Code has its own control.
  "effort",
  "fast",
  "autocompact",
  "usage",
  "rename",
  // These act on the provider's own terminal or desktop app.
  "color",
  "focus",
  "built-in-browser",
  "computer-use",
  "create-statusline",
  "work-pets:create-pet",
  "work-pets:pets",
  "work-pets:update-pet",
]);

/** One name is one entry across providers and accounts, whether it is listed as a command or a skill. */
export function slashMenuCommandKey(name: string): string {
  const key = ProviderSkills.providerSkillSearchText(name.trim());
  return key.startsWith(SYNCED_SKILL_PREFIX) ? key.slice(SYNCED_SKILL_PREFIX.length) : key;
}

export function isSlashMenuCommandShown(overrides: SlashMenuOverrides, name: string): boolean {
  const key = slashMenuCommandKey(name);
  return overrides[key] ?? !SLASH_MENU_HIDDEN_BY_DEFAULT.has(key);
}

/** Drops overrides that match the default, so "reset" is an empty record. */
export function setSlashMenuCommandsShown(
  overrides: SlashMenuOverrides,
  names: ReadonlyArray<string>,
  shown: boolean,
): Record<string, boolean> {
  const next = { ...overrides };
  for (const name of names) {
    const key = slashMenuCommandKey(name);
    if (shown === !SLASH_MENU_HIDDEN_BY_DEFAULT.has(key)) delete next[key];
    else next[key] = shown;
  }
  return next;
}

/** Hidden commands still run, so typing one's whole name brings it back. */
export function filterSlashMenuItems<
  T extends {
    readonly command?: OwnSlashCommand | ServerProviderSlashCommand;
    readonly skill?: ServerProviderSkill;
  },
>(items: ReadonlyArray<T>, overrides: SlashMenuOverrides, query: string): T[] {
  const typed = [query, query.replace(/^skill:/iu, "")].map(slashMenuCommandKey);
  return items.filter((item) => {
    const name =
      item.skill?.name ?? (typeof item.command === "object" ? item.command.name : item.command);
    return (
      name === undefined ||
      isSlashMenuCommandShown(overrides, name) ||
      typed.includes(slashMenuCommandKey(name))
    );
  });
}

/** The skills turned off for the agents of a project, or of the whole environment. */
export function disabledSkillsIn(
  settings: Pick<ServerSettings, "disabledSkills" | "projectSettingsOverrides"> | null | undefined,
  projectId: ProjectId | null | undefined,
): ReadonlyArray<string> {
  if (!settings) return NO_SKILLS;
  return mergeProjectDisabledSkills(
    settings.disabledSkills,
    projectId ? settings.projectSettingsOverrides[projectId]?.disabledSkills : undefined,
  );
}
const NO_SKILLS: ReadonlyArray<string> = [];

/**
 * What the menus offer of an agent's skills and commands: nothing it would refuse because the skill
 * is turned off. Most agents list a skill as a command too, so that goes with it.
 */
export function withoutDisabledSkills<
  Listed extends {
    readonly skills: ReadonlyArray<{ readonly name: string }>;
    readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  },
>(
  listed: Listed,
  driver: ServerProvider["driver"] | undefined,
  disabledSkills: ReadonlyArray<string>,
): Listed {
  if (driver === undefined || disabledSkills.length === 0 || !obeysDisabledSkills(driver)) {
    return listed;
  }
  const off = new Set(disabledSkills.map(slashMenuCommandKey));
  const isOn = ({ name }: { readonly name: string }) => !off.has(slashMenuCommandKey(name));
  return {
    ...listed,
    skills: listed.skills.filter(isOn),
    ...(getProviderClient(driver)?.nativeCommandsShadowSkills
      ? {}
      : { slashCommands: listed.slashCommands.filter(isOn) }),
  };
}

/** Where a server keeps managed skills. An agent that follows the link lists them by this path. */
const MANAGED_SKILL_STORE = /\/moorage\/skills\/(?:bundles|claude)\/[0-9a-f]{16,}(?:-r)?\//;

export function resolveProviderSkillSourceKind(
  skill: Pick<ServerProviderSkill, "path" | "scope"> & { readonly name?: string | undefined },
): ProviderSkillSourceKind {
  return skill.scope?.trim().toLowerCase() === "moorage" ||
    skill.name?.toLowerCase().startsWith("moorage:") ||
    MANAGED_SKILL_STORE.test(normalizePathSeparators(skill.path))
    ? "moorage"
    : ProviderSkills.resolveProviderSkillSourceKind(skill);
}

/** The link to a managed skill in a thread's folder, or the copy of it that Windows gets. */
const STAGED_SKILL = /\/\.agents\/skills\/moorage-([a-z0-9-]+)\/SKILL\.md$/i;

/**
 * An agent's skills with the managed ones its thread gets, for the `$` and `/` menus. A managed one
 * is `moorage:<name>`, so it never stands for a person's own skill of the same name; only its own
 * copies are left out.
 */
export function mergeMoorageSkillsIntoProviderSkills<
  Skill extends ProviderSkills.ProviderMentionSkill,
>(
  providerSkills: ReadonlyArray<Skill>,
  managed:
    | {
        readonly skills: ReadonlyArray<
          Pick<
            MoorageResolvedSkill,
            "name" | "description" | "mode" | "effectiveRev" | "replacesOwn"
          >
        >;
      }
    | null
    | undefined,
  /** The agent a menu is for, to leave out what it no longer has. A sent message can still name that. */
  driver?: string,
): Array<Skill | (ServerProviderSkill & ReplacingSkill)> {
  if (!managed) return [...providerSkills];
  const names = new Set<string>(managed.skills.map((skill) => skill.name));
  const hides = driver !== undefined && canHideSkills(driver);
  const replacing = new Set<string>(
    managed.skills.flatMap(({ name, replacesOwn }) => (replacesOwn && hides ? [name] : [])),
  );
  // Claude also refuses a command with the name of a hidden skill, be it a person's or built in.
  const replaced = new Set(driver === "claudeAgent" ? replacing : []);
  const own = providerSkills.filter((skill) => {
    const path = normalizePathSeparators(skill.path ?? "");
    if (MANAGED_SKILL_STORE.test(path)) return false;
    const staged = STAGED_SKILL.exec(path)?.[1];
    if (staged !== undefined && staged === skill.name) return !names.has(skill.name);
    const key = skillNameKey(skill);
    if (replacing.has(key)) {
      replaced.add(key);
      return false;
    }
    return !(skill.name.startsWith("moorage:") && names.has(skill.name.slice("moorage:".length)));
  });
  return [
    ...managed.skills.map((skill): ServerProviderSkill & ReplacingSkill => ({
      name: `moorage:${skill.name}`,
      displayName: `moorage:${skill.name}`,
      description: skill.description,
      shortDescription: skill.description,
      path: `moorage://skills/${skill.name}@v${skill.effectiveRev}`,
      scope: "moorage",
      enabled: true,
      userInvocable: true,
      ...(skill.mode === "on_request" ? { userInvocationOnly: true } : {}),
      ...(replaced.has(skill.name) ? { inPlaceOf: skill.name } : {}),
    })),
    ...own,
  ];
}
